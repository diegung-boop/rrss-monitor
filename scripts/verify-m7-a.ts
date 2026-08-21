/**
 * Read-only verification for the M7-A database foundation.
 * Usage: npx tsx scripts/verify-m7-a.ts
 */
import * as path from 'node:path';
import { config } from 'dotenv';
import pg from 'pg';
import { readMigrationFiles } from './migration-state';

config({ path: '.env.local' });

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function main() {
  if (!process.env.DATABASE_URL) {
    throw new Error('Missing DATABASE_URL in .env.local');
  }

  const localMigrations = readMigrationFiles(
    path.join(process.cwd(), 'supabase', 'migrations')
  );
  const client = new pg.Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });

  try {
    await client.connect();

    const { rows: appliedMigrations } = await client.query<{
      name: string;
      checksum: string;
    }>('SELECT name, checksum FROM public._migrations ORDER BY name');
    const localByName = new Map(
      localMigrations.map((migration) => [migration.name, migration.checksum])
    );

    assert(
      appliedMigrations.length === localMigrations.length,
      `Expected ${localMigrations.length} applied migrations, found ${appliedMigrations.length}`
    );
    for (const migration of appliedMigrations) {
      assert(localByName.has(migration.name), `Applied migration missing locally: ${migration.name}`);
      assert(
        migration.checksum === localByName.get(migration.name),
        `Checksum mismatch: ${migration.name}`
      );
    }

    const { rows: columns } = await client.query<{
      table_name: string;
      column_name: string;
      is_nullable: string;
    }>(`
      SELECT table_name, column_name, is_nullable
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND (
          (table_name = '_migrations' AND column_name = 'checksum')
          OR (table_name = 'collection_jobs' AND column_name IN (
            'next_attempt_at', 'last_transition_at', 'terminal_reason_code'
          ))
          OR (table_name = 'collection_job_attempts' AND column_name = 'provider')
        )
      ORDER BY table_name, column_name
    `);
    const columnKeys = new Set(columns.map((column) => `${column.table_name}.${column.column_name}`));
    for (const key of [
      '_migrations.checksum',
      'collection_jobs.next_attempt_at',
      'collection_jobs.last_transition_at',
      'collection_jobs.terminal_reason_code',
      'collection_job_attempts.provider',
    ]) {
      assert(columnKeys.has(key), `Missing M7-A column: ${key}`);
    }
    assert(
      columns.find((column) => column.table_name === '_migrations')?.is_nullable === 'NO',
      '_migrations.checksum must be NOT NULL'
    );
    assert(
      columns.find((column) =>
        column.table_name === 'collection_job_attempts' && column.column_name === 'provider'
      )?.is_nullable === 'YES',
      'collection_job_attempts.provider must remain nullable for M7-A legacy backfill'
    );

    const expectedConstraints = [
      'collection_jobs_status_check',
      'collection_jobs_retry_count_nonnegative',
      'collection_jobs_max_retries_nonnegative',
      'collection_jobs_retry_budget_check',
      'collection_job_attempts_number_positive',
      'collection_job_attempts_processing_retry_nonnegative',
      'collection_job_attempts_status_check',
      'collection_job_attempts_provider_run_check',
      'collection_job_attempts_terminal_timestamp_check',
      'collection_job_attempts_lease_shape_check',
      'collection_job_events_attempt_job_fk',
    ];
    const { rows: constraintRows } = await client.query<{ constraint_name: string }>(`
      SELECT constraint_name
      FROM information_schema.table_constraints
      WHERE table_schema = 'public'
        AND constraint_name = ANY($1::text[])
    `, [expectedConstraints]);
    const foundConstraints = new Set(constraintRows.map((row) => row.constraint_name));
    for (const constraint of expectedConstraints) {
      assert(foundConstraints.has(constraint), `Missing M7-A constraint: ${constraint}`);
    }

    const expectedIndexes = [
      'ux_collection_job_attempts_job_number',
      'ux_collection_job_attempts_provider_run',
      'ux_collection_job_attempts_one_active',
      'ux_collection_job_events_event_key',
      'ux_collection_jobs_active_target',
      'idx_collection_jobs_pending_eligible',
      'idx_collection_job_attempts_history',
      'idx_collection_job_attempts_expired_lease',
      'idx_collection_job_attempts_next_action',
      'idx_collection_job_events_job_history',
      'idx_collection_job_events_attempt_history',
    ];
    const { rows: indexRows } = await client.query<{ indexname: string }>(`
      SELECT indexname
      FROM pg_indexes
      WHERE schemaname = 'public' AND indexname = ANY($1::text[])
    `, [expectedIndexes]);
    const foundIndexes = new Set(indexRows.map((row) => row.indexname));
    for (const index of expectedIndexes) {
      assert(foundIndexes.has(index), `Missing M7-A index: ${index}`);
    }

    const { rows: triggerRows } = await client.query<{ trigger_name: string }>(`
      SELECT trigger_name
      FROM information_schema.triggers
      WHERE trigger_schema = 'public'
        AND event_object_table = 'collection_job_attempts'
    `);
    const triggers = new Set(triggerRows.map((row) => row.trigger_name));
    assert(
      triggers.has('enforce_collection_job_attempt_provider_run_immutability'),
      'Missing provider_run_id immutability trigger'
    );
    assert(
      triggers.has('set_collection_job_attempts_updated_at'),
      'Missing attempt updated_at trigger'
    );

    const { rows: backfillRows } = await client.query<{
      candidate_jobs: number;
      legacy_attempts: number;
      legacy_events: number;
      invalid_attempts: number;
    }>(`
      SELECT
        (SELECT count(*)::int FROM collection_jobs AS job WHERE
          job.status <> 'pending'
          OR job.retry_count > 0
          OR job.provider IS NOT NULL
          OR job.provider_run_id IS NOT NULL
          OR job.started_at IS NOT NULL
          OR job.completed_at IS NOT NULL
          OR job.error_message IS NOT NULL
        ) AS candidate_jobs,
        (SELECT count(*)::int FROM collection_job_attempts
          WHERE metadata @> '{"legacyBackfill": true}'::jsonb
        ) AS legacy_attempts,
        (SELECT count(*)::int FROM collection_job_events
          WHERE details @> '{"legacyBackfill": true}'::jsonb
        ) AS legacy_events,
        (SELECT count(*)::int FROM collection_job_attempts
          WHERE attempt_number <= 0
            OR processing_retry_count < 0
            OR (provider_run_id IS NOT NULL AND provider IS NULL)
            OR (status IN ('succeeded', 'partial', 'failed') AND completed_at IS NULL)
        ) AS invalid_attempts
    `);
    const backfill = backfillRows[0];
    assert(backfill.candidate_jobs === backfill.legacy_attempts, 'Legacy attempt backfill count mismatch');
    assert(backfill.legacy_attempts === backfill.legacy_events, 'Legacy event backfill count mismatch');
    assert(backfill.invalid_attempts === 0, 'Invalid attempts remain after M7-A');

    const rlsTables = [
      '_migrations',
      'actors',
      'collection_job_attempts',
      'collection_job_events',
      'collection_jobs',
      'contents',
      'entity_source_links',
      'interactions',
      'metric_snapshots',
      'monitored_entities',
      'organization_memberships',
      'organizations',
      'raw_payloads',
      'sources',
      'workspaces',
    ];
    const { rows: rlsRows } = await client.query<{ relname: string; relrowsecurity: boolean }>(`
      SELECT c.relname, c.relrowsecurity
      FROM pg_class AS c
      JOIN pg_namespace AS n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])
    `, [rlsTables]);
    assert(rlsRows.length === rlsTables.length, 'Not every expected table exists for RLS verification');
    assert(rlsRows.every((row) => row.relrowsecurity), 'RLS is not enabled on every M7-A table');

    const { rows: policyRows } = await client.query<{ count: number }>(`
      SELECT count(*)::int AS count
      FROM pg_policies
      WHERE schemaname = 'public' AND tablename = ANY($1::text[])
    `, [rlsTables]);
    assert(policyRows[0].count === 0, 'Default-deny tables unexpectedly have RLS policies');

    const { rows: stateRows } = await client.query<{
      jobs: number;
      attempts: number;
      events: number;
      raw_payloads: number;
      raw_processed: number;
      raw_errors: number;
    }>(`
      SELECT
        (SELECT count(*)::int FROM collection_jobs) AS jobs,
        (SELECT count(*)::int FROM collection_job_attempts) AS attempts,
        (SELECT count(*)::int FROM collection_job_events) AS events,
        (SELECT count(*)::int FROM raw_payloads) AS raw_payloads,
        (SELECT count(*)::int FROM raw_payloads WHERE is_processed) AS raw_processed,
        (SELECT count(*)::int FROM raw_payloads WHERE processing_error IS NOT NULL) AS raw_errors
    `);

    console.log(JSON.stringify({
      verifiedMigrations: appliedMigrations.length,
      backfill,
      databaseState: stateRows[0],
      providerNullableForLegacyBackfill: true,
      rlsDefaultDenyTables: rlsRows.length,
    }, null, 2));
    console.log('✓ M7-A verification passed.');
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(`✗ ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
