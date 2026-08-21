/**
 * Apply SQL migrations to Supabase PostgreSQL via direct connection.
 * Tracks applied migrations in a _migrations table to avoid re-applying.
 * Usage: npx tsx scripts/apply-migrations.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import { config } from 'dotenv';
import pg from 'pg';

config({ path: '.env.local' });

const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL) {
  console.error('Missing DATABASE_URL in .env.local');
  console.error('Format: postgresql://postgres:[password]@db.[ref].supabase.co:5432/postgres');
  process.exit(1);
}

async function main() {
  const migrationsDir = path.join(process.cwd(), 'supabase', 'migrations');
  const files = fs.readdirSync(migrationsDir)
    .filter(f => f.endsWith('.sql'))
    .sort();

  if (files.length === 0) {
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

    // Ensure migration tracking table exists
    await client.query(`
      CREATE TABLE IF NOT EXISTS _migrations (
        name text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    // Get already-applied migrations
    const { rows: applied } = await client.query('SELECT name FROM _migrations ORDER BY name');
    const appliedSet = new Set(applied.map(r => r.name));

    const pending = files.filter(f => !appliedSet.has(f));

    if (pending.length === 0) {
      console.log(`All ${files.length} migration(s) already applied. Nothing to do.`);
      return;
    }

    console.log(`Total: ${files.length} | Applied: ${appliedSet.size} | Pending: ${pending.length}\n`);

    for (const file of pending) {
      const filePath = path.join(migrationsDir, file);
      const sql = fs.readFileSync(filePath, 'utf-8');

      console.log(`Applying: ${file}...`);
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO _migrations (name) VALUES ($1)', [file]);
        await client.query('COMMIT');
        console.log(`  ✓ ${file} applied successfully`);
      } catch (error: any) {
        await client.query('ROLLBACK');
        console.error(`  ✗ ${file} failed:`);
        console.error(`    ${error.message}`);
        process.exit(1);
      }
    }

    console.log('\n✓ All pending migrations applied successfully.');
  } finally {
    await client.end();
  }
}

main();
