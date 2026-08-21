-- M7-A Foundation: expand the logical job and add durable attempts/events.
-- No worker, claim, dispatch, webhook, or retry behavior is enabled here.

ALTER TABLE collection_jobs
  ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_transition_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS terminal_reason_code text;

CREATE TABLE IF NOT EXISTS collection_job_attempts (
  id                      uuid        PRIMARY KEY DEFAULT uuid_generate_v4(),
  collection_job_id       uuid        NOT NULL REFERENCES collection_jobs(id) ON DELETE CASCADE,
  attempt_number          integer     NOT NULL,
  status                  text        NOT NULL,
  provider                text,
  provider_run_id         text,
  provider_status         text,
  processing_stage        text,
  next_action_at          timestamptz,
  lease_owner             text,
  lease_token             uuid,
  lease_expires_at        timestamptz,
  heartbeat_at            timestamptz,
  dispatch_started_at     timestamptz,
  dispatched_at           timestamptz,
  provider_started_at     timestamptz,
  provider_finished_at    timestamptz,
  processing_started_at   timestamptz,
  completed_at            timestamptz,
  processing_retry_count  integer     NOT NULL DEFAULT 0,
  failure_stage           text,
  failure_code            text,
  error_message           text,
  retryable               boolean,
  result_summary          jsonb,
  provider_metadata       jsonb       NOT NULL DEFAULT '{}',
  metadata                jsonb       NOT NULL DEFAULT '{}',
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE collection_job_attempts IS
  'Immutable provider-run identity and execution history for each logical collection job.';
COMMENT ON COLUMN collection_job_attempts.provider IS
  'Nullable only for incomplete M7-A legacy backfill. M7-B lifecycle-created attempts must have a known provider.';
COMMENT ON COLUMN collection_job_attempts.provider_run_id IS
  'External run identity. It may be assigned once and must never be replaced by a redispatch.';
COMMENT ON COLUMN collection_job_attempts.attempt_number IS
  'One-based execution number. max_retries counts additional retries, so maximum attempts = 1 + max_retries.';

CREATE TABLE IF NOT EXISTS collection_job_events (
  id                  uuid        PRIMARY KEY DEFAULT uuid_generate_v4(),
  collection_job_id   uuid        NOT NULL REFERENCES collection_jobs(id) ON DELETE CASCADE,
  attempt_id          uuid        REFERENCES collection_job_attempts(id) ON DELETE CASCADE,
  event_type          text        NOT NULL,
  event_key           text,
  stage               text,
  from_status         text,
  to_status           text,
  details             jsonb       NOT NULL DEFAULT '{}',
  created_at          timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE collection_job_events IS
  'Append-only lifecycle audit stream. Application access is limited to INSERT and read operations.';
COMMENT ON COLUMN collection_job_events.event_key IS
  'Optional idempotency key for replay-safe event insertion.';
