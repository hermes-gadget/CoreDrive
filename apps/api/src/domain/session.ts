import type { PoolClient } from "pg";
import type { SessionInfo } from "@coredrive/protocol";

// Noise may have created a bare row. Fill gaps only, then freeze the evidence on close.
export async function saveSession(db: PoolClient, user: string, id: string,
  info: SessionInfo, endedAt?: string) {
  const result = await db.query(
    `INSERT INTO sessions (id, user_id, started_at, last_seen_at, client, app_version,
        device_model, radio_freq, tx_air_secs_before, tx_air_secs_after, zero_tx_verified, ended_at)
     VALUES ($1, $2, COALESCE($9::timestamptz, $10::timestamptz, now()), now(), $3, $4,
        $5, $6, $7, $8, $7::bigint = $8::bigint, $10)
     ON CONFLICT (id) DO UPDATE SET
       last_seen_at = now(),
       started_at = CASE WHEN sessions.ended_at IS NOT NULL THEN sessions.started_at
                         ELSE LEAST(sessions.started_at, EXCLUDED.started_at) END,
       ended_at = COALESCE(sessions.ended_at, EXCLUDED.ended_at),
       client = CASE WHEN sessions.ended_at IS NOT NULL THEN sessions.client
           ELSE COALESCE(sessions.client, EXCLUDED.client) END,
       app_version = CASE WHEN sessions.ended_at IS NOT NULL THEN sessions.app_version
           ELSE COALESCE(sessions.app_version, EXCLUDED.app_version) END,
       device_model = CASE WHEN sessions.ended_at IS NOT NULL THEN sessions.device_model
           ELSE COALESCE(sessions.device_model, EXCLUDED.device_model) END,
       radio_freq = CASE WHEN sessions.ended_at IS NOT NULL THEN sessions.radio_freq
           ELSE COALESCE(sessions.radio_freq, EXCLUDED.radio_freq) END,
       tx_air_secs_before = CASE WHEN sessions.ended_at IS NOT NULL THEN sessions.tx_air_secs_before
           ELSE COALESCE(sessions.tx_air_secs_before, EXCLUDED.tx_air_secs_before) END,
       tx_air_secs_after = CASE WHEN sessions.ended_at IS NOT NULL THEN sessions.tx_air_secs_after
           ELSE COALESCE(sessions.tx_air_secs_after, EXCLUDED.tx_air_secs_after) END,
       zero_tx_verified = CASE WHEN sessions.ended_at IS NOT NULL THEN sessions.zero_tx_verified
           ELSE COALESCE(sessions.tx_air_secs_before, EXCLUDED.tx_air_secs_before) =
                COALESCE(sessions.tx_air_secs_after, EXCLUDED.tx_air_secs_after) END
     WHERE sessions.user_id = EXCLUDED.user_id
     RETURNING id, tx_air_secs_before, tx_air_secs_after, zero_tx_verified`,
    [id, user, info.client ?? "pwa", info.appVersion, info.device, info.radioFreq,
      info.txAirSecsBefore, info.txAirSecsAfter, info.startedAt, endedAt]);
  return result.rows[0];
}

// Old clients have no generation and are valid only before the first deletion.
// Hold this lock through commit so deletion cannot interleave with a writer.
export async function currentCapture(db: PoolClient, user: string, generation = 0) {
  const result = await db.query("SELECT data_generation FROM users WHERE id = $1 FOR UPDATE", [user]);
  return result.rows[0]?.data_generation === generation;
}
