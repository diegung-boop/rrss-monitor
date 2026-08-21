-- M7-A Foundation: derive one explicitly incomplete legacy attempt from each
-- job that contains evidence of an execution. Pristine pending jobs have no
-- attempt because no provider execution is known to have started.

UPDATE collection_jobs
SET
  last_transition_at = COALESCE(completed_at, started_at, created_at),
  next_attempt_at = CASE
    WHEN status = 'pending' THEN COALESCE(scheduled_at, created_at)
    ELSE next_attempt_at
  END;

WITH legacy_jobs AS (
  SELECT
    job.*,
    CASE
      WHEN job.status = 'pending' AND job.retry_count > 0
        THEN GREATEST(1, job.retry_count)
      ELSE job.retry_count + 1
    END AS legacy_attempt_number,
    CASE job.status
      WHEN 'completed' THEN 'succeeded'
      WHEN 'partial' THEN 'partial'
      WHEN 'failed' THEN 'failed'
      WHEN 'pending' THEN 'failed'
      ELSE job.status
    END AS legacy_attempt_status
  FROM collection_jobs AS job
  WHERE
    job.status <> 'pending'
    OR job.retry_count > 0
    OR job.provider IS NOT NULL
    OR job.provider_run_id IS NOT NULL
    OR job.started_at IS NOT NULL
    OR job.completed_at IS NOT NULL
    OR job.error_message IS NOT NULL
), inserted_attempts AS (
  INSERT INTO collection_job_attempts (
    collection_job_id,
    attempt_number,
    status,
    provider,
    provider_run_id,
    dispatched_at,
    completed_at,
    failure_stage,
    error_message,
    retryable,
    result_summary,
    metadata,
    created_at,
    updated_at
  )
  SELECT
    job.id,
    job.legacy_attempt_number,
    job.legacy_attempt_status,
    job.provider,
    job.provider_run_id,
    CASE
      WHEN job.provider_run_id IS NOT NULL THEN job.started_at
      ELSE NULL
    END,
    CASE
      WHEN job.legacy_attempt_status IN ('succeeded', 'partial', 'failed')
        THEN COALESCE(job.completed_at, job.started_at, job.created_at)
      ELSE NULL
    END,
    CASE
      WHEN job.legacy_attempt_status = 'failed' THEN 'legacy_unknown'
      ELSE NULL
    END,
    job.error_message,
    CASE
      WHEN job.status = 'pending' AND job.retry_count > 0 THEN true
      ELSE NULL
    END,
    job.result_summary,
    jsonb_build_object(
      'legacyBackfill', true,
      'historyIncomplete', true,
      'legacyJobStatus', job.status,
      'legacyRetryCount', job.retry_count,
      'legacyCompletedAtInferred',
        job.legacy_attempt_status IN ('succeeded', 'partial', 'failed')
        AND job.completed_at IS NULL
    ),
    job.created_at,
    COALESCE(job.completed_at, job.started_at, job.created_at)
  FROM legacy_jobs AS job
  RETURNING id, collection_job_id, attempt_number, status
)
INSERT INTO collection_job_events (
  collection_job_id,
  attempt_id,
  event_type,
  event_key,
  to_status,
  details,
  created_at
)
SELECT
  attempt.collection_job_id,
  attempt.id,
  'attempt.legacy_backfilled',
  'legacy-backfill:' || attempt.collection_job_id::text,
  attempt.status,
  jsonb_build_object(
    'legacyBackfill', true,
    'historyIncomplete', true,
    'attemptNumber', attempt.attempt_number
  ),
  now()
FROM inserted_attempts AS attempt;
