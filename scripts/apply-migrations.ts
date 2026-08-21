/**
 * Apply SQL migrations to Supabase PostgreSQL via direct connection.
 * Tracks applied migrations in a _migrations table to avoid re-applying.
 * Usage: npx tsx scripts/apply-migrations.ts
 */
import * as path from 'path';
import { config } from 'dotenv';
import pg from 'pg';
import {
  bootstrapMigrationState,
  readMigrationFiles,
  withMigrationAdvisoryLock,
} from './migration-state';

config({ path: '.env.local' });

const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL) {
  console.error('Missing DATABASE_URL in .env.local');
  console.error('Format: postgresql://postgres:[password]@db.[ref].supabase.co:5432/postgres');
  process.exit(1);
}

async function main() {
  const migrationsDir = path.join(process.cwd(), 'supabase', 'migrations');
  const migrations = readMigrationFiles(migrationsDir);

  if (migrations.length === 0) {
    console.log('No migration files found.');
    return;
  }

  const client = new pg.Client({
    connectionString: DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });

  try {
    console.log('Connecting to database...');
    await client.connect();
    console.log('✓ Connected.\n');

    await withMigrationAdvisoryLock(client, async () => {
      const bootstrap = await bootstrapMigrationState(client, migrations);
      if (bootstrap.trustOnFirstUseCount > 0) {
        console.log(
          `✓ Bootstrapped SHA-256 checksums for ${bootstrap.trustOnFirstUseCount} legacy migration(s).\n`
        );
      }

      const appliedSet = new Set(bootstrap.applied.map((migration) => migration.name));
      const pending = migrations.filter((migration) => !appliedSet.has(migration.name));

      if (pending.length === 0) {
        console.log(`All ${migrations.length} migration(s) already applied. Nothing to do.`);
        return;
      }

      console.log(
        `Total: ${migrations.length} | Applied: ${appliedSet.size} | Pending: ${pending.length}\n`
      );

      for (const migration of pending) {
        console.log(`Applying: ${migration.name}...`);
        try {
          await client.query('BEGIN');
          await client.query(migration.sql);
          await client.query(
            'INSERT INTO public._migrations (name, checksum) VALUES ($1, $2)',
            [migration.name, migration.checksum]
          );
          await client.query('COMMIT');
          console.log(`  ✓ ${migration.name} applied successfully`);
        } catch (error: any) {
          await client.query('ROLLBACK');
          throw new Error(`${migration.name} failed: ${error.message}`);
        }
      }

      console.log('\n✓ All pending migrations applied successfully.');
    });
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(`✗ ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
