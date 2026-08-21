-- Run only after restoring the pre-M7-A migration scripts. The M7-A runner
-- requires checksum and will bootstrap it again on its next execution.
ALTER TABLE public._migrations ALTER COLUMN checksum DROP NOT NULL;
ALTER TABLE public._migrations DROP COLUMN checksum;
