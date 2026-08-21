/**
 * Register a migration as already applied (without running it).
 * Usage: npx tsx scripts/register-migration.ts <filename>
 */
import { config } from 'dotenv';
import pg from 'pg';
import * as path from 'node:path';
import {
  bootstrapMigrationState,
  readMigrationFiles,
  withMigrationAdvisoryLock,
} from './migration-state';

config({ path: '.env.local' });

async function main() {
  const name = process.argv[2];
  if (!name) {
    console.error('Usage: npx tsx scripts/register-migration.ts <migration-filename>');
    process.exit(1);
  }

  if (!process.env.DATABASE_URL) {
    throw new Error('Missing DATABASE_URL in .env.local');
  }

  const migrations = readMigrationFiles(
    path.join(process.cwd(), 'supabase', 'migrations')
  );
  const requestedMigration = migrations.find((migration) => migration.name === name);
  if (!requestedMigration) {
    throw new Error(`Migration file not found: ${name}`);
  }

  const client = new pg.Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });

  try {
    await client.connect();
    await withMigrationAdvisoryLock(client, async () => {
      const bootstrap = await bootstrapMigrationState(client, migrations);
      const existing = bootstrap.applied.find((migration) => migration.name === name);
      if (existing) {
        console.log(`✓ Already registered with matching checksum: ${name}`);
        return;
      }

      await client.query('BEGIN');
      try {
        await client.query(
          'INSERT INTO public._migrations (name, checksum) VALUES ($1, $2)',
          [name, requestedMigration.checksum]
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }

      console.log(`✓ Registered with SHA-256 checksum: ${name}`);
    });
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(`✗ ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
