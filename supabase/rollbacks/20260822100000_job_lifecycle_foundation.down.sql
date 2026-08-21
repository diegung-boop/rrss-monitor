DROP TABLE IF EXISTS collection_job_events;
DROP TABLE IF EXISTS collection_job_attempts;

ALTER TABLE collection_jobs
  DROP COLUMN IF EXISTS terminal_reason_code,
  DROP COLUMN IF EXISTS last_transition_at,
  DROP COLUMN IF EXISTS next_attempt_at;
