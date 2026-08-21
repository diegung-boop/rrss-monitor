/**
 * Verify database schema: list tables, columns, indexes, and constraints.
 * Usage: npx tsx scripts/verify-schema.ts
 */
import { config } from 'dotenv';
import pg from 'pg';

config({ path: '.env.local' });

async function main() {
  const client = new pg.Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });

  await client.connect();

  // List all tables in public schema
  const { rows: tables } = await client.query(`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'public'
      AND table_type = 'BASE TABLE'
    ORDER BY table_name
  `);

  console.log('=== TABLES ===');
  for (const t of tables) {
    const { rows: cols } = await client.query(`
      SELECT column_name, data_type, is_nullable, column_default
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1
      ORDER BY ordinal_position
    `, [t.table_name]);

    console.log(`\n📋 ${t.table_name} (${cols.length} columns)`);
    for (const c of cols) {
      const nullable = c.is_nullable === 'YES' ? '?' : '!';
      const def = c.column_default ? ` = ${c.column_default}` : '';
      console.log(`   ${c.column_name}: ${c.data_type}${nullable}${def}`);
    }
  }

  // List unique constraints
  const { rows: constraints } = await client.query(`
    SELECT tc.table_name, tc.constraint_name, tc.constraint_type,
           string_agg(kcu.column_name, ', ' ORDER BY kcu.ordinal_position) AS columns
    FROM information_schema.table_constraints tc
    JOIN information_schema.key_column_usage kcu
      ON tc.constraint_name = kcu.constraint_name
    WHERE tc.table_schema = 'public'
      AND tc.constraint_type IN ('UNIQUE', 'PRIMARY KEY')
    GROUP BY tc.table_name, tc.constraint_name, tc.constraint_type
    ORDER BY tc.table_name, tc.constraint_type
  `);

  console.log('\n\n=== CONSTRAINTS (PK + UNIQUE) ===');
  for (const c of constraints) {
    console.log(`  ${c.table_name}.${c.constraint_name} [${c.constraint_type}] → (${c.columns})`);
  }

  // List indexes
  const { rows: indexes } = await client.query(`
    SELECT tablename, indexname, indexdef
    FROM pg_indexes
    WHERE schemaname = 'public'
      AND indexname LIKE 'idx_%'
    ORDER BY tablename, indexname
  `);

  console.log('\n\n=== CUSTOM INDEXES ===');
  for (const i of indexes) {
    console.log(`  ${i.indexname} on ${i.tablename}`);
  }

  // Count triggers
  const { rows: triggers } = await client.query(`
    SELECT trigger_name, event_object_table
    FROM information_schema.triggers
    WHERE trigger_schema = 'public'
    ORDER BY event_object_table
  `);

  console.log('\n\n=== TRIGGERS ===');
  for (const t of triggers) {
    console.log(`  ${t.trigger_name} → ${t.event_object_table}`);
  }

  await client.end();
}

main();
