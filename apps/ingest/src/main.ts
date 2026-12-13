import { createHash } from "node:crypto";
import { handle } from "./message.js";
import pg from "pg";
import mqtt from "mqtt";
import { z } from "zod";
import { envelopeSchema, gridId, normaliseObservation } from "@coredrive/protocol";

const env = z
  .object({
    DATABASE_URL: z.string().min(1),
    MQTT_URL: z.string().min(1),
    MQTT_USERNAME: z.string().min(1),
    MQTT_PASSWORD: z.string().min(1),
    MQTT_TOPIC_PREFIX: z.string().default("wardrive"),
  })
  .parse(process.env);

const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 5 });
pool.on("error", (error) => console.error("ingest: idle database client error", error));
pool.on("connect", (client) => {
  client.on("error", (error) => console.error("ingest: database client error", error));
});

const client = mqtt.connect(env.MQTT_URL, {
  username: env.MQTT_USERNAME,
  password: env.MQTT_PASSWORD,
  clientId: "coredrive-ingest",
  reconnectPeriod: 2000,
  connectTimeout: 10000,
  clean: false,
});

const inFlight = new Set<Promise<void>>();
let stopping = false;

client.on("connect", () => {
  console.log("ingest: mqtt connected");
  client.subscribe(`${env.MQTT_TOPIC_PREFIX}/#`, { qos: 1 }, (error) => {
    if (error) console.error("ingest: subscribe failed", error.message);
  });
});
client.on("error", (error) => console.error("ingest: mqtt error", error.message));

let consumedDelta = 0;
let heartbeatBusy = false;

async function flushHeartbeat(): Promise<void> {
  if (heartbeatBusy) return;
  heartbeatBusy = true;
  try {
    await pool.query(
      `INSERT INTO service_status (service, updated_at, mqtt_connected, consumed_total)
       VALUES ('ingest', now(), $1, $2)
       ON CONFLICT (service) DO UPDATE
         SET updated_at = now(),
             mqtt_connected = EXCLUDED.mqtt_connected,
             consumed_total = service_status.consumed_total + EXCLUDED.consumed_total`,
      [client.connected, consumedDelta],
    );
    consumedDelta = 0;
  } catch (error) {
    console.error("ingest: heartbeat failed", error instanceof Error ? error.message : error);
  } finally {
    heartbeatBusy = false;
  }
}

const heartbeat = setInterval(() => void flushHeartbeat(), 5000);
heartbeat.unref();
void flushHeartbeat();

// Never persist arbitrary packet bytes or coordinates for rejected messages.
async function quarantine(db: pg.PoolClient, raw: Buffer, reason: string) {
  const fingerprint = createHash("sha256").update(raw).digest("hex");
  await db.query("INSERT INTO audit_log (action, detail) VALUES ('ingest_rejected', $1)",
    [{ fingerprint, reason }]);
  console.error("ingest: quarantined packet", reason);
}

async function store(db: pg.PoolClient, raw: Buffer): Promise<void> {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw.toString("utf8"));
  } catch {
    return quarantine(db, raw, "invalid JSON");
  }
  const parsed = envelopeSchema.safeParse(parsedJson);
  if (!parsed.success) return quarantine(db, raw, "invalid envelope");
  const envelope = parsed.data;
  const result = normaliseObservation(envelope.obs, Math.floor(Date.parse(envelope.receivedAt) / 1000));
  if (!result.ok) return quarantine(db, raw, result.error);
  const { obs } = result.value;

  await db.query("BEGIN");
  try {
    const userResult = await db.query<{
      id: string;
      status: string;
      data_deleted_at: Date | null;
      data_generation: number;
    }>(
      `INSERT INTO users (username, last_seen)
       VALUES ($1, now())
       ON CONFLICT (username) DO UPDATE SET last_seen = now()
       RETURNING id, status, data_deleted_at, data_generation`,
      [envelope.username],
    );
    const user = userResult.rows[0];
    if (!user || user.status !== "active") {
      await db.query("ROLLBACK");
      return;
    }

    if (envelope.generation !== user.data_generation) {
      await db.query("ROLLBACK");
      await db.query(
        `UPDATE ingest_outbox
            SET delivered_at = now(), last_error = 'generation rejected'
          WHERE id = $1`,
        [envelope.id],
      );
      return;
    }

    if (
      user.data_deleted_at &&
      Date.parse(envelope.receivedAt) <= new Date(user.data_deleted_at).getTime()
    ) {
      await db.query("ROLLBACK");
      return;
    }

    if (envelope.sessionId) {
      await db.query(
        `INSERT INTO sessions (id, user_id, started_at, last_seen_at)
         VALUES ($1, $2, to_timestamp($3), now())
         ON CONFLICT (id) DO UPDATE SET last_seen_at = now()`,
        [envelope.sessionId, user.id, obs.time],
      );
    }

    const inserted = await db.query(
      `INSERT INTO observations (
          id, session_id, user_id, time, lat, lon, grid_id, accuracy_m, snr, rssi,
          route_type, packet_type, hops, hash_size, path_ids, heard_id, sender_key,
          packet_hash, payload_len, channel_hash, low_resolution, ambiguous, raw_frame,
          source, dedupe_key, reception_id, fix_age_ms
       ) VALUES (
          $1, $2, $3, to_timestamp($4), $5, $6, $7, $8, $9, $10,
          $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, false, NULL,
          $22, $23, $24, $25
       )
       ON CONFLICT (dedupe_key, time) DO NOTHING
       RETURNING id`,
      [
        envelope.id,
        envelope.sessionId,
        user.id,
        obs.time,
        obs.lat,
        obs.lon,
        gridId(obs.lat, obs.lon),
        obs.accuracyM ?? null,
        obs.snr ?? null,
        obs.rssi ?? null,
        obs.routeType,
        obs.packetType,
        obs.hops,
        obs.hashSize,
        obs.path,
        obs.heardId ?? null,
        obs.senderKey ?? null,
        obs.packetHash,
        obs.payloadLen ?? null,
        obs.channelHash ?? null,
        obs.hashSize < 2,
        envelope.source,
        envelope.dedupeKey,
        obs.receptionId ?? null,
        obs.fixAgeMs ?? null,
      ],
    );

    if (inserted.rowCount && envelope.sessionId) {
      await db.query(
        `UPDATE sessions
            SET obs_count = obs_count + 1, last_seen_at = now()
          WHERE id = $1`,
        [envelope.sessionId],
      );
    }

    await db.query(
      `UPDATE ingest_outbox
          SET delivered_at = now(), last_error = NULL
        WHERE id = $1`,
      [envelope.id],
    );

    await db.query("COMMIT");
    consumedDelta += 1;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}

async function storeMessage(raw: Buffer): Promise<void> {
  const db = await pool.connect();
  try {
    try {
      await store(db, raw);
    } catch (error) {
      // PostgreSQL class 22 is a data exception, not a connection failure.
      if (!(error instanceof pg.DatabaseError) || !error.code?.startsWith("22")) throw error;
      await quarantine(db, raw, error.code);
    }
  } finally {
    db.release();
  }
}

function track(task: Promise<void>): void {
  inFlight.add(task);
  void task.then(
    () => inFlight.delete(task),
    () => inFlight.delete(task),
  );
}

// mqtt.js 5.x has no manualAcks/publicationAck in its public typings, so the
// documented handleMessage hook provides the manual acknowledgement instead:
// the QoS 1 PUBACK is only sent once the callback runs, i.e. after storage.
client.handleMessage = (packet, callback) => {
  const topic = packet.topic;
  const expected = `${env.MQTT_TOPIC_PREFIX}/`;
  if (!topic.startsWith(expected) || !topic.endsWith("/packets")) {
    callback();
    return;
  }
  if (stopping) return callback(new Error("Stopping"));

  const payload =
    typeof packet.payload === "string" ? Buffer.from(packet.payload) : packet.payload;

  const stream = client.stream;
  track(handle(storeMessage(payload), callback, () => {
    // MQTT.js reconnects after reconnectPeriod with the same persistent ID.
    console.error("ingest: storage failed; requesting redelivery");
    if (!stopping && client.stream === stream) stream.destroy();
  }));
};

async function shutdown(): Promise<void> {
  stopping = true;
  client.end(true);
  while (inFlight.size > 0) {
    await Promise.allSettled([...inFlight]);
  }
  await pool.end();
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
