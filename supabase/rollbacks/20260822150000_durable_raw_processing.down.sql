-- Rollback for M7-C Durable Processing.
-- This aborts rather than deleting retry observations that the legacy unique
-- key cannot represent.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM raw_payloads
    WHERE external_id IS NOT NULL
    GROUP BY collection_job_id, source_id, external_id
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION
      'Cannot rollback durable RAW identity: multiple attempts contain the same legacy job/source/external_id';
  END IF;
END;
$$;

DROP INDEX IF EXISTS idx_raw_payloads_retryable_processing;
DROP INDEX IF EXISTS idx_raw_payloads_attempt_processing;

ALTER TABLE raw_payloads
  DROP CONSTRAINT IF EXISTS raw_payloads_attempt_dedupe_key_unique,
  DROP CONSTRAINT IF EXISTS raw_payloads_processed_state_check,
  DROP CONSTRAINT IF EXISTS raw_payloads_processing_attempts_nonnegative_check,
  DROP CONSTRAINT IF EXISTS raw_payloads_dedupe_key_nonempty_check,
  DROP CONSTRAINT IF EXISTS raw_payloads_attempt_job_fk;

ALTER TABLE raw_payloads
  ADD CONSTRAINT raw_payloads_collection_job_id_source_id_external_id_key
    UNIQUE (collection_job_id, source_id, external_id);

CREATE INDEX idx_raw_payloads_unprocessed
  ON raw_payloads(collection_job_id, is_processed)
  WHERE is_processed = false;

ALTER TABLE raw_payloads
  DROP COLUMN IF EXISTS processing_attempts,
  DROP COLUMN IF EXISTS processed_at,
  DROP COLUMN IF EXISTS dedupe_key,
  DROP COLUMN IF EXISTS collection_job_attempt_id;
