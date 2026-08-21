/**
 * Register a migration as already applied (without running it).
 * Usage: npx tsx scripts/register-migration.ts <filename>
 */
import { config } from 'dotenv';
import pg from 'pg';

config({ path: '.env.local' });

async function main() {
  const name = process.argv[2];
  if (!name) {
    console.error('Usage: npx tsx scripts/register-migration.ts <migration-filename>');
    process.exit(1);
  }

  const client = new pg.Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });

  await client.connect();
  await client.query(`
    CREATE TABLE IF NOT EXISTS _migrations (
      name text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  await client.query(
    'INSERT INTO _migrations (name) VALUES ($1) ON CONFLICT (name) DO NOTHING',
    [name]
  );
  console.log(`✓ Registered: ${name}`);
  await client.end();
}

main();
