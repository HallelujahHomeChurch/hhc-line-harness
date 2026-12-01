ALTER TABLE groups ADD COLUMN booking_joined_at timestamptz;
UPDATE groups SET booking_joined_at = active_from WHERE booking_only AND state = 'active' AND booking_left_at IS NOT NULL;
