import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface MigrationSource {
  name: string;
  checksum: string;
}

export interface MigrationFile extends MigrationSource {
  filePath: string;
  sql: string;
}

export interface MigrationTableReference {
  schema: string;
  table: string;
}

export interface MigrationQueryClient {
  query: (queryText: string, values?: any[]) => Promise<{ rows: any[] }>;
}

export interface AppliedMigration {
  name: string;
  checksum: string;
}

export interface MigrationBootstrapResult {
  applied: AppliedMigration[];
  trustOnFirstUseCount: number;
}

export const DEFAULT_MIGRATION_TABLE: MigrationTableReference = {
  schema: 'public',
  table: '_migrations',
};

export function quoteSqlIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

export function migrationTableSql(
  reference: MigrationTableReference = DEFAULT_MIGRATION_TABLE
): string {
  return `${quoteSqlIdentifier(reference.schema)}.${quoteSqlIdentifier(reference.table)}`;
}

/** SHA-256 of the exact bytes stored in the migration file. */
export function calculateMigrationChecksum(contents: Buffer | string): string {
  return createHash('sha256').update(contents).digest('hex');
}

export function readMigrationFiles(migrationsDir: string): MigrationFile[] {
  return fs.readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'))
    .sort()
    .map((name) => {
      const filePath = path.join(migrationsDir, name);
      const contents = fs.readFileSync(filePath);

      return {
        name,
        filePath,
        sql: contents.toString('utf8'),
        checksum: calculateMigrationChecksum(contents),
      };
    });
}

function buildMigrationMap(migrations: readonly MigrationSource[]): Map<string, MigrationSource> {
  const migrationMap = new Map<string, MigrationSource>();

  for (const migration of migrations) {
    if (migrationMap.has(migration.name)) {
      throw new Error(`Duplicate local migration filename: ${migration.name}`);
    }
    migrationMap.set(migration.name, migration);
  }

  return migrationMap;
}

/**
 * Serialize every migration runner that targets the same tracking table.
 * The session-level lock remains held while bootstrap and pending migrations run.
 */
export async function withMigrationAdvisoryLock<T>(
  client: MigrationQueryClient,
  callback: () => Promise<T>,
  reference: MigrationTableReference = DEFAULT_MIGRATION_TABLE
): Promise<T> {
  const lockName = `rrss-monitor:migrations:${reference.schema}.${reference.table}`;
  await client.query('SELECT pg_advisory_lock(hashtext($1))', [lockName]);

  try {
    return await callback();
  } finally {
    await client.query('SELECT pg_advisory_unlock(hashtext($1))', [lockName]);
  }
}

/**
 * Upgrade the migration tracking table before normal migration discovery.
 *
 * Deterministic legacy bootstrap sequence (inside one transaction):
 * 1. create the tracking table when this is a clean installation;
 * 2. add a nullable checksum column when this is a legacy installation;
 * 3. validate stored checksums and trust-on-first-use only NULL legacy rows;
 * 4. enforce checksum NOT NULL after every applied row is accounted for.
 *
 * A failure rolls the entire bootstrap transaction back. The caller must hold
 * withMigrationAdvisoryLock for this bootstrap and all subsequent migrations.
 */
export async function bootstrapMigrationState(
  client: MigrationQueryClient,
  localMigrations: readonly MigrationSource[],
  reference: MigrationTableReference = DEFAULT_MIGRATION_TABLE
): Promise<MigrationBootstrapResult> {
  const tableSql = migrationTableSql(reference);
  const migrationMap = buildMigrationMap(localMigrations);
  let transactionOpen = false;

  try {
    await client.query('BEGIN');
    transactionOpen = true;

    await client.query(`
      CREATE TABLE IF NOT EXISTS ${tableSql} (
        name text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now(),
        checksum text
      )
    `);
    await client.query(`ALTER TABLE ${tableSql} ADD COLUMN IF NOT EXISTS checksum text`);

    const { rows } = await client.query(
      `SELECT name, checksum FROM ${tableSql} ORDER BY name FOR UPDATE`
    );

    let trustOnFirstUseCount = 0;
    for (const row of rows) {
      const localMigration = migrationMap.get(row.name);
      if (!localMigration) {
        throw new Error(
          `Applied migration is missing from the local migration directory: ${row.name}`
        );
      }

      if (row.checksum === null) {
        await client.query(
          `UPDATE ${tableSql} SET checksum = $2 WHERE name = $1 AND checksum IS NULL`,
          [row.name, localMigration.checksum]
        );
        trustOnFirstUseCount += 1;
        continue;
      }

      if (row.checksum !== localMigration.checksum) {
        throw new Error(
          `Migration checksum mismatch for ${row.name}: the applied file has changed`
        );
      }
    }

    await client.query(`ALTER TABLE ${tableSql} ALTER COLUMN checksum SET NOT NULL`);

    const { rows: appliedRows } = await client.query(
      `SELECT name, checksum FROM ${tableSql} ORDER BY name`
    );
    await client.query('COMMIT');
    transactionOpen = false;

    return {
      applied: appliedRows,
      trustOnFirstUseCount,
    };
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Preserve the bootstrap error; closing the connection releases the lock.
      }
    }
    throw error;
  }
}
