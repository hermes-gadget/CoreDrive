-- Timescale unique indexes must include time. The account lock serializes the
-- outbox check against already-delivered UUIDs after the outbox retention window.
ALTER TABLE observations ADD COLUMN IF NOT EXISTS reception_id uuid;
ALTER TABLE observations ADD COLUMN IF NOT EXISTS fix_age_ms integer;
CREATE INDEX IF NOT EXISTS observations_reception_idx ON observations (user_id, reception_id)
  WHERE reception_id IS NOT NULL;
