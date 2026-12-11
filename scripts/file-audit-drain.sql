-- Run after all Gateway workers that admitted either file write have drained.
-- Use the existing private operations connection; return counts only.
BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '3s';
-- The operator has already confirmed admission and upstream HTTP drain. Refuse
-- a snapshot that overlaps an older API transaction or cannot inspect its state.
WITH api AS (
  SELECT count(*) AS in_flight FROM pg_stat_activity
  WHERE datname = current_database() AND application_name = 'hhc-line-harness'
    AND (state IS NULL OR xact_start <= transaction_timestamp())
), facts AS (
  SELECT count(*) FILTER (WHERE state = 'pending') AS pending,
         count(*) FILTER (WHERE state = 'pending' AND lease_until > now()) AS leased,
         count(*) FILTER (WHERE state = 'dead_letter') AS dead_letter
  FROM audit_outbox WHERE action IN ('line.source.retry', 'line.source.unshare')
)
SELECT pending, leased, dead_letter, in_flight, (pending = 0 AND dead_letter = 0 AND in_flight = 0) AS drained FROM facts, api
\gset
\echo file_audit_pending :pending leased :leased dead_letter :dead_letter api_transactions :in_flight
COMMIT;
\if :drained
\echo File audit drain verified
\else
\echo Keep the compatible dispatcher serving and reconcile Audit delivery.
DO $$ BEGIN RAISE EXCEPTION 'file audit not drained'; END $$;
\endif
