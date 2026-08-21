-- M7-A Foundation: formalize the checksum-aware migration tracking schema.
--
-- scripts/apply-migrations.ts performs a transactional compatibility bootstrap
-- before it discovers pending migrations: legacy rows receive a SHA-256 checksum
-- by trust-on-first-use, then checksum becomes NOT NULL. Consequently this file
-- is deliberately idempotent and records the desired final schema without
-- creating a circular dependency on the runner.

CREATE TABLE IF NOT EXISTS public._migrations (
  name        text        PRIMARY KEY,
  applied_at  timestamptz NOT NULL DEFAULT now(),
  checksum    text
);

ALTER TABLE public._migrations
  ADD COLUMN IF NOT EXISTS checksum text;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public._migrations WHERE checksum IS NULL) THEN
    RAISE EXCEPTION
      'Cannot enforce _migrations.checksum: legacy rows must be bootstrapped by scripts/apply-migrations.ts first';
  END IF;
END;
$$;

ALTER TABLE public._migrations
  ALTER COLUMN checksum SET NOT NULL;

COMMENT ON COLUMN public._migrations.checksum IS
  'SHA-256 of the exact bytes in the applied local migration file.';
