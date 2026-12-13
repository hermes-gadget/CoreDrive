import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { currentCapture, saveSession } from "../domain/session.js";
import { sessionInfoSchema } from "@coredrive/protocol";
import { z } from "zod";
import { pool } from "../db/pool.js";
import { authenticate } from "../auth/authenticate.js";
import { generateApiKey, hashApiKey, keyPrefix } from "../auth/apiKeys.js";
import { USER_DATA_DELETIONS } from "../domain/userData.js";

const keySchema = z.object({ label: z.string().max(64).optional() });
const settingsSchema = z.object({ shareInfrastructure: z.boolean() });

export async function meRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/v1/me", { preHandler: authenticate }, async (request, reply) => {
    const auth = request.auth!;
    if (!pool) return reply.code(503).send({ error: { code: "unavailable" } });

    const { rows } = await pool.query(
      `SELECT
         (SELECT count(*)::int FROM sessions WHERE user_id = $1) AS sessions,
         (SELECT count(*)::int FROM observations WHERE user_id = $1) AS observations,
         (SELECT max(time) FROM observations WHERE user_id = $1) AS last_observation,
         (SELECT data_generation FROM users WHERE id = $1) AS generation,
         (SELECT share_infrastructure FROM users WHERE id = $1) AS share_infrastructure`,
      [auth.userId],
    );

    return {
      user: { username: auth.username },
      counts: {
        sessions: rows[0].sessions,
        observations: rows[0].observations,
        last_observation: rows[0].last_observation,
      },
      generation: rows[0].generation,
      settings: { shareInfrastructure: rows[0].share_infrastructure ?? false },
    };
  });

  app.patch("/api/v1/me/settings", { preHandler: authenticate }, async (request, reply) => {
    const auth = request.auth!;
    if (!pool) return reply.code(503).send({ error: { code: "unavailable" } });

    const parsed = settingsSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: { code: "invalid_payload" } });
    }

    await pool.query("UPDATE users SET share_infrastructure = $2 WHERE id = $1", [
      auth.userId,
      parsed.data.shareInfrastructure,
    ]);

    // Turning the opt-in off must remove what was published, not just stop
    // future uploads.
    if (!parsed.data.shareInfrastructure) {
      await pool.query("DELETE FROM repeaters WHERE owner_id = $1", [auth.userId]);
    }

    return { settings: { shareInfrastructure: parsed.data.shareInfrastructure } };
  });

  app.get("/api/v1/me/sessions", { preHandler: authenticate }, async (request, reply) => {
    const auth = request.auth!;
    if (!pool) return reply.code(503).send({ error: { code: "unavailable" } });

    const { rows } = await pool.query(
      `SELECT id, started_at, last_seen_at, ended_at, client, app_version,
              device_model, radio_freq, obs_count
         FROM sessions
        WHERE user_id = $1
        ORDER BY started_at DESC
        LIMIT 100`,
      [auth.userId],
    );
    return { sessions: rows };
  });

  app.get("/api/v1/me/observations", { preHandler: authenticate }, async (request, reply) => {
    const auth = request.auth!;
    if (!pool) return reply.code(503).send({ error: { code: "unavailable" } });

    const parsed = z
      .object({ limit: z.coerce.number().int().min(1).max(500).default(100) })
      .safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: { code: "invalid_payload" } });
    }

    const { rows } = await pool.query(
      `SELECT id, session_id, time, lat, lon, accuracy_m, snr, rssi, hops, hash_size,
              path_ids, heard_id, packet_hash, low_resolution
         FROM observations
        WHERE user_id = $1
        ORDER BY time DESC
        LIMIT $2`,
      [auth.userId, parsed.data.limit],
    );
    return { observations: rows };
  });

  app.get("/api/v1/me/keys", { preHandler: authenticate }, async (request, reply) => {
    const auth = request.auth!;
    if (!pool) return reply.code(503).send({ error: { code: "unavailable" } });

    const { rows } = await pool.query(
      `SELECT id, key_prefix, label, created_at, last_used_at, revoked_at
         FROM api_keys
        WHERE user_id = $1 AND revoked_at IS NULL
        ORDER BY created_at DESC`,
      [auth.userId],
    );
    return { keys: rows };
  });

  app.post("/api/v1/me/keys", { preHandler: authenticate }, async (request, reply) => {
    const auth = request.auth!;
    if (!pool) return reply.code(503).send({ error: { code: "unavailable" } });

    const parsed = keySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: { code: "invalid_payload" } });
    }

    const key = generateApiKey();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [auth.userId]);

      const { rows } = await client.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM api_keys WHERE user_id = $1 AND revoked_at IS NULL",
        [auth.userId],
      );
      if (Number(rows[0]?.count ?? 0) >= 3) {
        await client.query("ROLLBACK");
        return reply
          .code(429)
          .send({ error: { code: "rate_limited", message: "Maximum of 3 active keys" } });
      }

      await client.query(
        `INSERT INTO api_keys (id, user_id, key_hash, key_prefix, label)
         VALUES ($1, $2, $3, $4, $5)`,
        [randomUUID(), auth.userId, hashApiKey(key), keyPrefix(key), parsed.data.label ?? null],
      );
      await client.query("COMMIT");

      return reply.code(201).send({ key, prefix: keyPrefix(key), label: parsed.data.label ?? null });
    } catch (error) {
      await client.query("ROLLBACK");
      request.log.error(error);
      return reply.code(500).send({ error: { code: "internal" } });
    } finally {
      client.release();
    }
  });

  app.delete("/api/v1/me/keys/:id", { preHandler: authenticate }, async (request, reply) => {
    const auth = request.auth!;
    if (!pool) return reply.code(503).send({ error: { code: "unavailable" } });

    const parsed = z.object({ id: z.string().uuid() }).safeParse(request.params);
    if (!parsed.success) {
      return reply.code(400).send({ error: { code: "invalid_payload" } });
    }

    const { rowCount } = await pool.query(
      `UPDATE api_keys SET revoked_at = now()
        WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL`,
      [parsed.data.id, auth.userId],
    );
    if (rowCount === 0) {
      return reply.code(404).send({ error: { code: "not_found" } });
    }
    return reply.code(204).send();
  });

  app.post("/api/v1/sessions/:id/finalize", { preHandler: authenticate }, async (request, reply) => {
    const auth = request.auth!;
    if (!pool) return reply.code(503).send({ error: { code: "unavailable" } });

    const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
    const body = sessionInfoSchema.extend({ endedAt: z.string().datetime().optional() })
      .safeParse(request.body ?? {});

    if (!params.success || !body.success) {
      return reply.code(400).send({ error: { code: "invalid_payload" } });
    }

    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      if (!await currentCapture(db, auth.userId, body.data.generation)) {
        await db.query("ROLLBACK");
        return reply.code(409).send({ error: { code: "stale_generation" } });
      }
      const row = await saveSession(db, auth.userId, params.data.id, body.data,
        body.data.endedAt ?? new Date().toISOString());
      await db.query("COMMIT");
      if (!row) return reply.code(403).send({ error: { code: "forbidden" } });
      return row;
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally {
      db.release();
    }
  });

  app.delete("/api/v1/me/data", { preHandler: authenticate }, async (request, reply) => {
    const auth = request.auth!;
    if (!pool) return reply.code(503).send({ error: { code: "unavailable" } });

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const updated = await client.query(
        "UPDATE users SET data_deleted_at = now(), data_generation = data_generation + 1 WHERE id = $1 RETURNING data_generation",
        [auth.userId],
      );
      const deleted: Record<string, number> = {};
      for (const item of USER_DATA_DELETIONS) {
        const value = item.column === "username" ? auth.username : auth.userId;
        const result = await client.query(
          `DELETE FROM ${item.table} WHERE ${item.column} = $1`,
          [value],
        );
        deleted[item.key] = result.rowCount ?? 0;
      }
      await client.query(
        `INSERT INTO audit_log (username, action, detail, ip)
         VALUES ($1, 'delete_own_data', $2, $3)`,
        [auth.username, deleted, request.ip],
      );
      await client.query("COMMIT");

      return { deleted, generation: updated.rows[0].data_generation };
    } catch (error) {
      await client.query("ROLLBACK");
      request.log.error(error);
      return reply.code(500).send({ error: { code: "internal" } });
    } finally {
      client.release();
    }
  });
}