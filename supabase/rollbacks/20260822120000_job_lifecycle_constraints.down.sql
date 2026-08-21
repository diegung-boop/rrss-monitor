DROP TRIGGER IF EXISTS set_collection_job_attempts_updated_at ON collection_job_attempts;
DROP TRIGGER IF EXISTS enforce_collection_job_attempt_provider_run_immutability ON collection_job_attempts;
DROP FUNCTION IF EXISTS enforce_attempt_provider_run_immutability();

DROP INDEX IF EXISTS idx_collection_job_events_attempt_history;
DROP INDEX IF EXISTS idx_collection_job_events_job_history;
DROP INDEX IF EXISTS idx_collection_job_attempts_next_action;
DROP INDEX IF EXISTS idx_collection_job_attempts_expired_lease;
DROP INDEX IF EXISTS idx_collection_job_attempts_history;
DROP INDEX IF EXISTS idx_collection_jobs_pending_eligible;
DROP INDEX IF EXISTS ux_collection_jobs_active_target;
DROP INDEX IF EXISTS ux_collection_job_events_event_key;
ALTER TABLE collection_job_events DROP CONSTRAINT IF EXISTS collection_job_events_attempt_job_fk;
DROP INDEX IF EXISTS ux_collection_job_attempts_id_job;
DROP INDEX IF EXISTS ux_collection_job_attempts_one_active;
DROP INDEX IF EXISTS ux_collection_job_attempts_provider_run;
DROP INDEX IF EXISTS ux_collection_job_attempts_job_number;

ALTER TABLE collection_job_attempts
  DROP CONSTRAINT IF EXISTS collection_job_attempts_lease_shape_check,
  DROP CONSTRAINT IF EXISTS collection_job_attempts_terminal_timestamp_check,
  DROP CONSTRAINT IF EXISTS collection_job_attempts_provider_run_check,
  DROP CONSTRAINT IF EXISTS collection_job_attempts_status_check,
  DROP CONSTRAINT IF EXISTS collection_job_attempts_processing_retry_nonnegative,
  DROP CONSTRAINT IF EXISTS collection_job_attempts_number_positive;

ALTER TABLE collection_jobs
  DROP CONSTRAINT IF EXISTS collection_jobs_retry_budget_check,
  DROP CONSTRAINT IF EXISTS collection_jobs_max_retries_nonnegative,
  DROP CONSTRAINT IF EXISTS collection_jobs_retry_count_nonnegative,
  DROP CONSTRAINT IF EXISTS collection_jobs_status_check,
  ADD CONSTRAINT valid_status CHECK (
    status IN ('pending', 'dispatched', 'running', 'processing', 'completed', 'failed', 'partial')
  );
