ALTER TABLE runtime_state
 ADD COLUMN maintenance_revision bigint NOT NULL DEFAULT 0 CHECK (maintenance_revision >= 0),
 ADD COLUMN maintenance_id uuid,
 ADD COLUMN maintenance_channel text,
 ADD COLUMN maintenance_generation bigint,
 ADD COLUMN maintenance_evidence text,
 ADD COLUMN maintenance_receipt jsonb,
 ADD CONSTRAINT maintenance_session_closed CHECK (
   (maintenance_id IS NULL AND maintenance_channel IS NULL AND maintenance_generation IS NULL AND maintenance_evidence IS NULL)
   OR (maintenance_id IS NOT NULL AND maintenance_channel IS NOT NULL AND maintenance_channel <> ''
       AND maintenance_generation IS NOT NULL AND maintenance_generation = generation
       AND maintenance_evidence IS NOT NULL AND maintenance_evidence ~ '^[0-9a-f]{64}$' AND mode = 'closed')
 );

-- An explicit recovery close invalidates the routine maintenance session; mode-only updates keep the old recovery CLI fenced.
CREATE FUNCTION invalidate_maintenance_on_close() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF OLD.maintenance_id IS NOT NULL AND NEW.mode='closed' AND NEW.maintenance_id=OLD.maintenance_id THEN
   NEW.maintenance_id := NULL;
   NEW.maintenance_channel := NULL;
   NEW.maintenance_generation := NULL;
   NEW.maintenance_evidence := NULL;
   NEW.maintenance_revision := OLD.maintenance_revision+1;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER invalidate_maintenance_on_close BEFORE UPDATE OF mode ON runtime_state
 FOR EACH ROW EXECUTE FUNCTION invalidate_maintenance_on_close();
