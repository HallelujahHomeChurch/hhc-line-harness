CREATE TABLE booking_drafts (
  id uuid PRIMARY KEY,
  group_id uuid NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  group_revision bigint NOT NULL,
  actor_id text NOT NULL,
  runtime_generation bigint NOT NULL,
  source_key text NOT NULL,
  ciphertext text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX booking_drafts_expiry ON booking_drafts(expires_at);
CREATE INDEX booking_drafts_source ON booking_drafts(source_key);
