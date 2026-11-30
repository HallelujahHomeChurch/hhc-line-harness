ALTER TABLE groups ADD COLUMN booking_only boolean NOT NULL DEFAULT false;

-- Older API revisions also honor the archive boundary during a mixed-version rollback.
CREATE FUNCTION prevent_booking_group_collection() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM groups WHERE id=NEW.group_id AND booking_only) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER prevent_booking_group_collection BEFORE INSERT ON sources
FOR EACH ROW EXECUTE FUNCTION prevent_booking_group_collection();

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
