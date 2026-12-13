import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { batchSchema, observationSchema } from "@coredrive/protocol";
import { config } from "../config.js";
import { pool } from "../db/pool.js";
import { authenticate } from "../auth/authenticate.js";
import { dedupeKey, normaliseObservation, type NormalisedObservation } from "../domain/observations.js";
import { ingestItems } from "../metrics.js";

function credentialRateLimitKey(request: FastifyRequest): string {
  const authorization = request.headers.authorization;
  const apiKey = request.headers["x-api-key"];
  const credential =
    typeof authorization === "string" && authorization.startsWith("Bearer ")
      ? authorization
      : typeof apiKey === "string" && apiKey.startsWith("wdk_")
        ? apiKey
        : request.ip;
  return createHash("sha256").update(credential).digest("hex");
}

export async function ingestRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    "/api/v1/ingest",
    {
      preHandler: authenticate,
      bodyLimit: 131072,
      config: {
        rateLimit: {
          max: 30,
          timeWindow: "1 minute",
          keyGenerator: credentialRateLimitKey,
        },
      },
    },
    async (request, reply) => {
      const auth = request.auth;
      if (!auth || !pool) {
        return reply
          .code(503)
          .send({ error: { code: "unavailable", message: "Service unavailable" } });
      }

      const parsed = batchSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: "invalid_payload",
            message: "Invalid ingest body",
            details: parsed.error.issues.slice(0, 10),
          },
        });
      }

      const { session, data } = parsed.data;
      const sessionId = session?.id ?? randomUUID();
      const errors: Array<{ index: number; message: string }> = [];
      const statuses = data.map(() => "rejected");
      const prepared: Array<{ index: number; obs: NormalisedObservation; key: string }> = [];

      for (const [index, obs] of data.entries()) {
        const row = observationSchema.safeParse(obs);
        if (!row.success) {
          const issue = row.error.issues[0]!;
          errors.push({ index, message: `${issue.path.join(".")}: ${issue.message}` });
          continue;
        }
        const result = normaliseObservation(row.data);
        if (!result.ok) {
          errors.push({ index, message: result.error });
          continue;
        }
        prepared.push({
          index,
          obs: result.value,
          key: dedupeKey(
            auth.username,
            result.value.obs,
            result.value.obs.lat,
            result.value.obs.lon,
          ),
        });
      }

      if (prepared.length === 0) {
        ingestItems.inc({ result: "rejected" }, errors.length);
        return reply.code(202).send({
          accepted: 0, rejected: errors.length, duplicates: 0, sessionId, errors, statuses,
        });
      }

      const client = await pool.connect();
      try {
        await client.query("BEGIN");

        const userUpsert = await client.query<{ data_generation: number }>(
          `INSERT INTO users (username, last_seen)
           VALUES ($1, now())
           ON CONFLICT (username) DO UPDATE SET last_seen = now()
           RETURNING data_generation`,
          [auth.username],
        );
        const generation = userUpsert.rows[0]?.data_generation ?? 0;

        const sessionOwner = await client.query<{ user_id: string }>(
          "SELECT user_id FROM sessions WHERE id = $1",
          [sessionId],
        );
        if (sessionOwner.rows[0] && sessionOwner.rows[0].user_id !== auth.userId) {
          await client.query("ROLLBACK");
          return reply
            .code(403)
            .send({ error: { code: "forbidden", message: "Session belongs to another user" } });
        }

        const sessionUpsert = await client.query<{ id: string }>(
          `INSERT INTO sessions (id, user_id, started_at, last_seen_at, client, app_version, device_model, radio_freq,
                                 tx_air_secs_before, tx_air_secs_after, zero_tx_verified)
           VALUES ($1, $2, now(), now(), $3, $4, $5, $6, $7, $8,
                   CASE WHEN $7::bigint IS NULL OR $8::bigint IS NULL THEN NULL
                        ELSE $7::bigint = $8::bigint END)
           ON CONFLICT (id) DO UPDATE
             SET last_seen_at = now(),
                 client = COALESCE(EXCLUDED.client, sessions.client),
                 app_version = COALESCE(EXCLUDED.app_version, sessions.app_version),
                 device_model = COALESCE(EXCLUDED.device_model, sessions.device_model),
                 radio_freq = COALESCE(EXCLUDED.radio_freq, sessions.radio_freq),
                 tx_air_secs_before = COALESCE(EXCLUDED.tx_air_secs_before, sessions.tx_air_secs_before),
                 tx_air_secs_after = COALESCE(EXCLUDED.tx_air_secs_after, sessions.tx_air_secs_after),
                 zero_tx_verified = COALESCE(EXCLUDED.zero_tx_verified, sessions.zero_tx_verified)
           WHERE sessions.user_id = EXCLUDED.user_id
           RETURNING id`,
          [
            sessionId,
            auth.userId,
            session?.client ?? "pwa",
            session?.appVersion ?? null,
            session?.device ?? null,
            session?.radioFreq ?? null,
            session?.txAirSecsBefore ?? null,
            session?.txAirSecsAfter ?? null,
          ],
        );

        if (sessionUpsert.rowCount === 0) {
          await client.query("ROLLBACK");
          return reply
            .code(403)
            .send({ error: { code: "forbidden", message: "Session belongs to another user" } });
        }

        let accepted = 0;
        let duplicates = 0;

        for (const item of prepared) {
          const id = randomUUID();
          const envelope = {
            v: 1,
            kind: "observation",
            id,
            username: auth.username,
            sessionId,
            source: item.obs.obs.type === "OBS" ? "pwa" : "api",
            receivedAt: new Date().toISOString(),
            generation,
            dedupeKey: item.key,
            obs: { ...item.obs.obs, rawFrame: undefined },
          };

          const inserted = await client.query(
            `INSERT INTO ingest_outbox (id, username, topic, payload, dedupe_key)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (dedupe_key) DO NOTHING
             RETURNING id`,
            [
              id,
              auth.username,
              `${config.MQTT_TOPIC_PREFIX}/${auth.username}/packets`,
              envelope,
              item.key,
            ],
          );

          if (inserted.rowCount === 0) {
            statuses[item.index] = "duplicate";
            duplicates += 1;
          } else {
            statuses[item.index] = "accepted";
            accepted += 1;
          }
        }

        await client.query("UPDATE sessions SET last_seen_at = now() WHERE id = $1", [sessionId]);

        await client.query("COMMIT");

        ingestItems.inc({ result: "accepted" }, accepted);
        ingestItems.inc({ result: "duplicate" }, duplicates);
        ingestItems.inc({ result: "rejected" }, errors.length);

        return reply.code(202).send({
          accepted,
          rejected: errors.length,
          duplicates,
          sessionId,
          errors,
          statuses,
        });
      } catch (error) {
        await client.query("ROLLBACK");
        request.log.error(error);
        return reply
          .code(500)
          .send({ error: { code: "internal", message: "Failed to accept observations" } });
      } finally {
        client.release();
      }
    },
  );
}