ALTER TABLE groups ADD COLUMN booking_left_at timestamptz;
ALTER TABLE groups ADD COLUMN booking_only boolean NOT NULL DEFAULT false;
ALTER TABLE groups ADD CONSTRAINT booking_group_no_presenter
CHECK (NOT booking_only OR NOT sharing_enabled);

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
  private_reply boolean NOT NULL DEFAULT false,
  expires_at timestamptz NOT NULL
);
CREATE INDEX booking_drafts_expiry ON booking_drafts(expires_at);
CREATE INDEX booking_drafts_source ON booking_drafts(source_key);

CREATE TABLE booking_contexts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), group_id uuid NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
 actor_id text NOT NULL, group_revision bigint NOT NULL, runtime_generation bigint NOT NULL,
 actor_user_id uuid, binding_generation bigint, source_key text NOT NULL,
 resume_ciphertext text, expires_at timestamptz NOT NULL, CHECK ((actor_user_id IS NULL) = (binding_generation IS NULL))
);
CREATE INDEX booking_contexts_expiry ON booking_contexts(expires_at);
ALTER TABLE booking_drafts
  ADD COLUMN context_id uuid REFERENCES booking_contexts(id) ON DELETE CASCADE,
  ADD COLUMN challenge_id uuid;
