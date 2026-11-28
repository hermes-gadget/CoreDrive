-- P1 privacy: contacts are private by default. Only an explicit opt-in may
-- publish repeater infrastructure, and a contact row belongs to the account
-- that contributed it so "delete my data" can remove it.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS share_infrastructure boolean NOT NULL DEFAULT false;

ALTER TABLE repeaters
  ADD COLUMN IF NOT EXISTS owner_id uuid REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE repeaters
  ADD COLUMN IF NOT EXISTS visibility text NOT NULL DEFAULT 'private';

ALTER TABLE repeaters DROP CONSTRAINT IF EXISTS repeaters_visibility_check;
ALTER TABLE repeaters
  ADD CONSTRAINT repeaters_visibility_check CHECK (visibility IN ('private', 'public'));

-- Rows from before this migration have no owner and must not survive as
-- anonymous public data.
DELETE FROM repeaters;
ALTER TABLE repeaters ALTER COLUMN owner_id SET NOT NULL;

-- One row per contributor, so two users may publish the same repeater without
-- overwriting each other. The public API deduplicates by public key.
ALTER TABLE repeaters DROP CONSTRAINT IF EXISTS repeaters_pkey;
ALTER TABLE repeaters ADD PRIMARY KEY (owner_id, id);

CREATE INDEX IF NOT EXISTS repeaters_public_idx
  ON repeaters (id, last_heard DESC)
  WHERE visibility = 'public' AND node_type = 'repeater';
