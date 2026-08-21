-- M7-C Durable Processing: bind every RAW observation to the immutable attempt
-- that produced it and make normalization progress durable and replayable.

ALTER TABLE raw_payloads
  ADD COLUMN IF NOT EXISTS collection_job_attempt_id uuid,
  ADD COLUMN IF NOT EXISTS dedupe_key text,
  ADD COLUMN IF NOT EXISTS processed_at timestamptz,
  ADD COLUMN IF NOT EXISTS processing_attempts integer NOT NULL DEFAULT 0;

-- Every legacy job has exactly one backfilled attempt after M7-A. Refuse to
-- guess if that invariant is not true for a RAW-bearing legacy job.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM raw_payloads raw
    LEFT JOIN LATERAL (
      SELECT count(*)::integer AS attempt_count
      FROM collection_job_attempts attempt
      WHERE attempt.collection_job_id = raw.collection_job_id
    ) attempts ON true
    WHERE raw.collection_job_attempt_id IS NULL
      AND attempts.attempt_count <> 1
  ) THEN
    RAISE EXCEPTION
      'Cannot backfill raw_payloads.collection_job_attempt_id: a RAW-bearing job does not have exactly one attempt';
  END IF;
END;
$$;

UPDATE raw_payloads raw
SET collection_job_attempt_id = attempt.id
FROM collection_job_attempts attempt
WHERE raw.collection_job_attempt_id IS NULL
  AND attempt.collection_job_id = raw.collection_job_id;

-- jsonb::text is deterministic for a given jsonb value in PostgreSQL. Existing
-- external IDs keep the original identity semantics; missing IDs use a payload
-- fingerprint so NULL no longer bypasses uniqueness.
UPDATE raw_payloads
SET dedupe_key = CASE
  WHEN external_id IS NOT NULL THEN 'external:' || external_id
  ELSE 'payload:' || encode(sha256(convert_to(payload::text, 'UTF8')), 'hex')
END
WHERE dedupe_key IS NULL;

UPDATE raw_payloads
SET processed_at = collected_at
WHERE is_processed = true
  AND processed_at IS NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM raw_payloads
    WHERE collection_job_attempt_id IS NULL
       OR dedupe_key IS NULL
       OR btrim(dedupe_key) = ''
  ) THEN
    RAISE EXCEPTION 'Cannot enforce durable RAW identity: incomplete backfill remains';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM raw_payloads
    GROUP BY collection_job_attempt_id, dedupe_key
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Cannot enforce durable RAW identity: duplicate attempt/dedupe_key rows exist';
  END IF;
END;
$$;

ALTER TABLE raw_payloads
  ALTER COLUMN collection_job_attempt_id SET NOT NULL,
  ALTER COLUMN dedupe_key SET NOT NULL,
  ADD CONSTRAINT raw_payloads_attempt_job_fk
    FOREIGN KEY (collection_job_attempt_id, collection_job_id)
    REFERENCES collection_job_attempts(id, collection_job_id)
    ON DELETE CASCADE,
  ADD CONSTRAINT raw_payloads_dedupe_key_nonempty_check
    CHECK (btrim(dedupe_key) <> ''),
  ADD CONSTRAINT raw_payloads_processing_attempts_nonnegative_check
    CHECK (processing_attempts >= 0),
  ADD CONSTRAINT raw_payloads_processed_state_check
    CHECK (
      is_processed = false
      OR (processed_at IS NOT NULL AND processing_error IS NULL)
    );

ALTER TABLE raw_payloads
  DROP CONSTRAINT IF EXISTS raw_payloads_collection_job_id_source_id_external_id_key;

ALTER TABLE raw_payloads
  ADD CONSTRAINT raw_payloads_attempt_dedupe_key_unique
    UNIQUE (collection_job_attempt_id, dedupe_key);

DROP INDEX IF EXISTS idx_raw_payloads_unprocessed;

CREATE INDEX idx_raw_payloads_attempt_processing
  ON raw_payloads(collection_job_attempt_id, is_processed, collected_at, id);

CREATE INDEX idx_raw_payloads_retryable_processing
  ON raw_payloads(collection_job_attempt_id, processing_attempts, collected_at, id)
  WHERE is_processed = false;

COMMENT ON COLUMN raw_payloads.collection_job_attempt_id IS
  'Immutable execution attempt that produced this provider observation.';
COMMENT ON COLUMN raw_payloads.dedupe_key IS
  'Attempt-scoped identity. Uses external_id when present and a canonical payload digest otherwise.';
COMMENT ON COLUMN raw_payloads.is_processed IS
  'True only after normalization and all metric snapshots for this RAW item succeed.';
COMMENT ON COLUMN raw_payloads.processing_error IS
  'Last structured processing failure. Cleared only after a successful replay.';
COMMENT ON COLUMN raw_payloads.processing_attempts IS
  'Number of durable normalization starts for this RAW item, including crashed executions.';
