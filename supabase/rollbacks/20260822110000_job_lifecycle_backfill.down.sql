DELETE FROM collection_job_events
WHERE details @> '{"legacyBackfill": true}'::jsonb;

DELETE FROM collection_job_attempts
WHERE metadata @> '{"legacyBackfill": true}'::jsonb;

UPDATE collection_jobs
SET next_attempt_at = NULL;
