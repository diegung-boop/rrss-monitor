-- M7-B Lifecycle: every lifecycle-created attempt must have a provider.
-- The only nullable-provider exception is an explicitly marked M7-A legacy row.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM collection_job_attempts
    WHERE provider IS NULL
      AND NOT (metadata @> '{"legacyBackfill": true}'::jsonb)
  ) THEN
    RAISE EXCEPTION 'Cannot require attempt provider: non-legacy attempts without provider exist';
  END IF;
END;
$$;

ALTER TABLE collection_job_attempts
  ADD CONSTRAINT collection_job_attempts_provider_required_check CHECK (
    provider IS NOT NULL
    OR metadata @> '{"legacyBackfill": true}'::jsonb
  );

COMMENT ON CONSTRAINT collection_job_attempts_provider_required_check
  ON collection_job_attempts IS
  'Provider is mandatory for M7-B lifecycle attempts; only M7-A legacy backfill rows may omit it.';
