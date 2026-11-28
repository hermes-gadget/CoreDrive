import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authenticate } from "../auth/authenticate.js";
import { pool } from "../db/pool.js";
import { repeaterContacts } from "../domain/privacy.js";

const NODE_TYPES: Record<number, string> = {
  1: "chat",
  2: "repeater",
  3: "room",
  4: "sensor",
};

const contactSchema = z.object({
  pubkey: z.string().regex(/^[0-9a-f]{64}$/i),
  nodeType: z.number().int().min(0).max(15),
  flags: z.number().int().min(0).max(255).optional(),
  outPath: z.string().regex(/^[0-9a-f]{0,128}$/i).optional(),
  outPathLen: z.number().int().min(0).max(64).optional(),
  name: z.string().max(64).nullable().optional(),
  lastAdvert: z.number().int().min(0).optional(),
  lat: z.number().min(-90).max(90).nullable().optional(),
  lon: z.number().min(-180).max(180).nullable().optional(),
  lastMod: z.number().int().min(0).optional(),
});

const bodySchema = z.object({
  contacts: z.array(contactSchema).min(1).max(500),
});

/**
 * Contacts come from the radio's own address book. They are advisory: the
 * canonical identity is the full public key, and a position is only stored
 * when the radio reports a plausible one. Nothing here transmits.
 */
export async function registryRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    "/api/v1/registry/contacts",
    {
      preHandler: authenticate,
      bodyLimit: 262144,
      config: { rateLimit: { max: 6, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      if (!pool) return reply.code(503).send({ error: { code: "unavailable" } });

      const parsed = bodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .code(400)
          .send({ error: { code: "invalid_payload", details: parsed.error.issues.slice(0, 10) } });
      }

      const client = await pool.connect();
      try {
        // A radio address book contains people, rooms and sensors. Only
        // repeaters are infrastructure, and even those are published only
        // after the account explicitly opts in.
        const infrastructure = repeaterContacts(parsed.data.contacts);
        const skipped = parsed.data.contacts.length - infrastructure.length;
        if (infrastructure.length === 0) {
          return reply.code(202).send({ accepted: 0, skipped });
        }

        const optIn = await client.query<{ share_infrastructure: boolean }>(
          "SELECT share_infrastructure FROM users WHERE id = $1",
          [request.auth!.userId],
        );
        if (!optIn.rows[0]?.share_infrastructure) {
          return reply.code(403).send({ error: { code: "opt_in_required" } });
        }

        await client.query("BEGIN");
        let accepted = 0;

        for (const contact of infrastructure) {
          const pubkey = contact.pubkey.toLowerCase();
          const lat = contact.lat ?? null;
          const lon = contact.lon ?? null;
          const hasPosition =
            lat !== null &&
            lon !== null &&
            Math.abs(lat) <= 90 &&
            Math.abs(lon) <= 180 &&
            !(lat === 0 && lon === 0);
          const heardAt =
            contact.lastAdvert && contact.lastAdvert > 0
              ? new Date(contact.lastAdvert * 1000)
              : null;

          const result = await client.query(
            `INSERT INTO repeaters (
                owner_id, id, public_key, name, node_type, lat, lon, first_heard,
                last_heard, ambiguous, source, out_path, out_path_len, visibility,
                updated_at
             ) VALUES ($1, $2, $2, $3, $4, $5, $6, $7, $7, false, 'contact', $8, $9,
                       'public', now())
             ON CONFLICT (owner_id, id) DO UPDATE
               SET name = COALESCE(EXCLUDED.name, repeaters.name),
                   node_type = COALESCE(EXCLUDED.node_type, repeaters.node_type),
                   lat = COALESCE(EXCLUDED.lat, repeaters.lat),
                   lon = COALESCE(EXCLUDED.lon, repeaters.lon),
                   first_heard = LEAST(repeaters.first_heard, EXCLUDED.first_heard),
                   last_heard = GREATEST(repeaters.last_heard, EXCLUDED.last_heard),
                   source = COALESCE(repeaters.source, 'contact'),
                   visibility = 'public',
                   out_path = COALESCE(EXCLUDED.out_path, repeaters.out_path),
                   out_path_len = COALESCE(EXCLUDED.out_path_len, repeaters.out_path_len),
                   updated_at = now()`,
            [
              request.auth!.userId,
              pubkey,
              contact.name ?? null,
              NODE_TYPES[contact.nodeType] ?? null,
              hasPosition ? lat : null,
              hasPosition ? lon : null,
              heardAt,
              contact.outPath?.toLowerCase() ?? null,
              contact.outPathLen ?? null,
            ],
          );
          accepted += result.rowCount ?? 0;
        }

        await client.query("COMMIT");
        return reply.code(202).send({ accepted, skipped });
      } catch (error) {
        await client.query("ROLLBACK");
        request.log.error(error);
        return reply.code(500).send({ error: { code: "internal" } });
      } finally {
        client.release();
      }
    },
  );

  // Withdraw everything this account has published.
  app.delete(
    "/api/v1/registry/contacts",
    { preHandler: authenticate, config: { rateLimit: { max: 6, timeWindow: "1 minute" } } },
    async (request, reply) => {
      if (!pool) return reply.code(503).send({ error: { code: "unavailable" } });
      const result = await pool.query("DELETE FROM repeaters WHERE owner_id = $1", [
        request.auth!.userId,
      ]);
      return { deleted: result.rowCount ?? 0 };
    },
  );
}
