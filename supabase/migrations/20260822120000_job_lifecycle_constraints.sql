-- M7-A Foundation: validate legacy data before enforcing lifecycle invariants.
-- Guards intentionally fail instead of silently repairing ambiguous records.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM collection_jobs
    WHERE retry_count < 0 OR max_retries < 0 OR retry_count > max_retries
  ) THEN
    RAISE EXCEPTION 'Cannot enforce collection job retry constraints: invalid legacy counters exist';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM collection_job_attempts
    WHERE attempt_number <= 0 OR processing_retry_count < 0
  ) THEN
    RAISE EXCEPTION 'Cannot enforce collection job attempt counters: invalid legacy values exist';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM collection_job_attempts
    WHERE provider_run_id IS NOT NULL AND provider IS NULL
  ) THEN
    RAISE EXCEPTION 'Cannot enforce provider run ownership: provider_run_id without provider exists';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM collection_job_attempts
    WHERE status IN ('succeeded', 'partial', 'failed') AND completed_at IS NULL
  ) THEN
    RAISE EXCEPTION 'Cannot enforce terminal attempt timestamps: completed_at is missing';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM collection_jobs
    WHERE target_identifier IS NOT NULL
      AND status IN ('pending', 'dispatching', 'dispatched', 'running', 'processing')
    GROUP BY workspace_id, source_id, target_identifier
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Cannot enforce active logical job uniqueness: duplicate active targets exist';
  END IF;
END;
$$;

ALTER TABLE collection_jobs
  DROP CONSTRAINT IF EXISTS valid_status;

ALTER TABLE collection_jobs
  ADD CONSTRAINT collection_jobs_status_check CHECK (
    status IN (
      'pending', 'dispatching', 'dispatched', 'running', 'processing',
      'completed', 'partial', 'failed'
    )
  ),
  ADD CONSTRAINT collection_jobs_retry_count_nonnegative CHECK (retry_count >= 0),
  ADD CONSTRAINT collection_jobs_max_retries_nonnegative CHECK (max_retries >= 0),
  ADD CONSTRAINT collection_jobs_retry_budget_check CHECK (retry_count <= max_retries);

COMMENT ON COLUMN collection_jobs.max_retries IS
  'Number of additional retries after the initial attempt. max_retries=3 allows at most 4 attempts.';
COMMENT ON COLUMN collection_jobs.retry_count IS
  'Number of additional retry attempts consumed/scheduled; the initial attempt is not counted.';

ALTER TABLE collection_job_attempts
  ADD CONSTRAINT collection_job_attempts_number_positive CHECK (attempt_number > 0),
  ADD CONSTRAINT collection_job_attempts_processing_retry_nonnegative CHECK (processing_retry_count >= 0),
  ADD CONSTRAINT collection_job_attempts_status_check CHECK (
    status IN ('dispatching', 'dispatched', 'running', 'processing', 'succeeded', 'partial', 'failed')
  ),
  ADD CONSTRAINT collection_job_attempts_provider_run_check CHECK (
    provider_run_id IS NULL OR provider IS NOT NULL
  ),
  ADD CONSTRAINT collection_job_attempts_terminal_timestamp_check CHECK (
    status NOT IN ('succeeded', 'partial', 'failed') OR completed_at IS NOT NULL
  ),
  ADD CONSTRAINT collection_job_attempts_lease_shape_check CHECK (
    (lease_owner IS NULL AND lease_token IS NULL AND lease_expires_at IS NULL)
    OR
    (lease_owner IS NOT NULL AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)
  );

CREATE UNIQUE INDEX ux_collection_job_attempts_job_number
  ON collection_job_attempts(collection_job_id, attempt_number);

CREATE UNIQUE INDEX ux_collection_job_attempts_provider_run
  ON collection_job_attempts(provider, provider_run_id)
  WHERE provider IS NOT NULL AND provider_run_id IS NOT NULL;

CREATE UNIQUE INDEX ux_collection_job_attempts_one_active
  ON collection_job_attempts(collection_job_id)
  WHERE status IN ('dispatching', 'dispatched', 'running', 'processing');

CREATE UNIQUE INDEX ux_collection_job_attempts_id_job
  ON collection_job_attempts(id, collection_job_id);

ALTER TABLE collection_job_events
  ADD CONSTRAINT collection_job_events_attempt_job_fk
  FOREIGN KEY (attempt_id, collection_job_id)
  REFERENCES collection_job_attempts(id, collection_job_id)
  ON DELETE CASCADE;

CREATE UNIQUE INDEX ux_collection_job_events_event_key
  ON collection_job_events(event_key)
  WHERE event_key IS NOT NULL;

CREATE UNIQUE INDEX ux_collection_jobs_active_target
  ON collection_jobs(workspace_id, source_id, target_identifier)
  WHERE target_identifier IS NOT NULL
    AND status IN ('pending', 'dispatching', 'dispatched', 'running', 'processing');

CREATE INDEX idx_collection_jobs_pending_eligible
  ON collection_jobs(next_attempt_at, created_at, id)
  WHERE status = 'pending';

CREATE INDEX idx_collection_job_attempts_history
  ON collection_job_attempts(collection_job_id, attempt_number DESC);

CREATE INDEX idx_collection_job_attempts_expired_lease
  ON collection_job_attempts(lease_expires_at, id)
  WHERE lease_expires_at IS NOT NULL
    AND status IN ('dispatching', 'dispatched', 'running', 'processing');

CREATE INDEX idx_collection_job_attempts_next_action
  ON collection_job_attempts(next_action_at, id)
  WHERE next_action_at IS NOT NULL
    AND status IN ('dispatching', 'dispatched', 'running', 'processing');

CREATE INDEX idx_collection_job_events_job_history
  ON collection_job_events(collection_job_id, created_at, id);

CREATE INDEX idx_collection_job_events_attempt_history
  ON collection_job_events(attempt_id, created_at, id)
  WHERE attempt_id IS NOT NULL;

CREATE OR REPLACE FUNCTION enforce_attempt_provider_run_immutability()
RETURNS trigger AS $$
BEGIN
  IF OLD.provider_run_id IS NOT NULL
     AND NEW.provider_run_id IS DISTINCT FROM OLD.provider_run_id THEN
    RAISE EXCEPTION 'provider_run_id is immutable once assigned'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER enforce_collection_job_attempt_provider_run_immutability
  BEFORE UPDATE OF provider_run_id ON collection_job_attempts
  FOR EACH ROW
  EXECUTE FUNCTION enforce_attempt_provider_run_immutability();

CREATE TRIGGER set_collection_job_attempts_updated_at
  BEFORE UPDATE ON collection_job_attempts
  FOR EACH ROW
  EXECUTE FUNCTION update_updated_at_column();
