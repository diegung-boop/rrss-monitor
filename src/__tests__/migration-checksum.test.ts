import { afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { getClient, query } from '../lib/db';
import {
  bootstrapMigrationState,
  calculateMigrationChecksum,
  migrationTableSql,
  type MigrationSource,
  type MigrationTableReference,
  withMigrationAdvisoryLock,
} from '../../scripts/migration-state';

describe('Migration checksum bootstrap', () => {
  const createdTables: MigrationTableReference[] = [];

  function newTrackingTable(): MigrationTableReference {
    const reference = {
      schema: 'public',
      table: `migration_checksum_test_${randomUUID().replaceAll('-', '')}`,
    };
    createdTables.push(reference);
    return reference;
  }

  const migration = (name: string, contents: string): MigrationSource => ({
    name,
    checksum: calculateMigrationChecksum(Buffer.from(contents, 'utf8')),
  });

  afterEach(async () => {
    for (const reference of createdTables.splice(0)) {
      await query(`DROP TABLE IF EXISTS ${migrationTableSql(reference)}`);
    }
  });

  it('bootstraps a legacy database without the checksum column', async () => {
    const reference = newTrackingTable();
    const table = migrationTableSql(reference);
    const local = [migration('001_legacy.sql', 'SELECT 1;\n')];
    await query(`CREATE TABLE ${table} (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    await query(`INSERT INTO ${table} (name) VALUES ($1)`, [local[0].name]);

    const client = await getClient();
    try {
      const result = await withMigrationAdvisoryLock(
        client,
        () => bootstrapMigrationState(client, local, reference),
        reference
      );
      expect(result.trustOnFirstUseCount).toBe(1);
      expect(result.applied).toEqual([{ name: local[0].name, checksum: local[0].checksum }]);
    } finally {
      client.release();
    }

    const column = await query<{ is_nullable: string }>(`
      SELECT is_nullable FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = $2 AND column_name = 'checksum'
    `, [reference.schema, reference.table]);
    expect(column.rows[0].is_nullable).toBe('NO');
  });

  it('finishes a partially updated database with a nullable checksum column', async () => {
    const reference = newTrackingTable();
    const table = migrationTableSql(reference);
    const local = [
      migration('001_existing.sql', 'SELECT 1;'),
      migration('002_missing_hash.sql', 'SELECT 2;'),
    ];
    await query(`CREATE TABLE ${table} (
      name text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now(),
      checksum text
    )`);
    await query(`INSERT INTO ${table} (name, checksum) VALUES ($1, $2), ($3, NULL)`, [
      local[0].name,
      local[0].checksum,
      local[1].name,
    ]);

    const client = await getClient();
    try {
      const result = await withMigrationAdvisoryLock(
        client,
        () => bootstrapMigrationState(client, local, reference),
        reference
      );
      expect(result.trustOnFirstUseCount).toBe(1);
      expect(result.applied).toHaveLength(2);
    } finally {
      client.release();
    }
  });

  it('creates the tracking schema on a clean installation from zero', async () => {
    const reference = newTrackingTable();
    const client = await getClient();
    try {
      const result = await withMigrationAdvisoryLock(
        client,
        () => bootstrapMigrationState(client, [], reference),
        reference
      );
      expect(result).toEqual({ applied: [], trustOnFirstUseCount: 0 });
    } finally {
      client.release();
    }

    const columns = await query<{ column_name: string; is_nullable: string }>(`
      SELECT column_name, is_nullable
      FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = $2
      ORDER BY ordinal_position
    `, [reference.schema, reference.table]);
    expect(columns.rows.map((row) => row.column_name)).toEqual(['name', 'applied_at', 'checksum']);
    expect(columns.rows.find((row) => row.column_name === 'checksum')?.is_nullable).toBe('NO');
  });

  it('is a no-op on the second execution after bootstrap', async () => {
    const reference = newTrackingTable();
    const table = migrationTableSql(reference);
    const local = [migration('001_repeat.sql', 'SELECT true;')];
    await query(`CREATE TABLE ${table} (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    await query(`INSERT INTO ${table} (name) VALUES ($1)`, [local[0].name]);

    const client = await getClient();
    try {
      const first = await withMigrationAdvisoryLock(
        client,
        () => bootstrapMigrationState(client, local, reference),
        reference
      );
      const second = await withMigrationAdvisoryLock(
        client,
        () => bootstrapMigrationState(client, local, reference),
        reference
      );
      expect(first.trustOnFirstUseCount).toBe(1);
      expect(second.trustOnFirstUseCount).toBe(0);
      expect(second.applied).toEqual(first.applied);
    } finally {
      client.release();
    }
  });

  it('rolls back a failed bootstrap and succeeds safely on the next execution', async () => {
    const reference = newTrackingTable();
    const table = migrationTableSql(reference);
    const first = migration('001_first.sql', 'SELECT 1;');
    const second = migration('002_second.sql', 'SELECT 2;');
    await query(`CREATE TABLE ${table} (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    await query(`INSERT INTO ${table} (name) VALUES ($1), ($2)`, [first.name, second.name]);

    const client = await getClient();
    try {
      await expect(withMigrationAdvisoryLock(
        client,
        () => bootstrapMigrationState(client, [first], reference),
        reference
      )).rejects.toThrow(`Applied migration is missing from the local migration directory: ${second.name}`);

      const columnAfterFailure = await client.query(`
        SELECT count(*)::int AS count
        FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = $2 AND column_name = 'checksum'
      `, [reference.schema, reference.table]);
      expect(columnAfterFailure.rows[0].count).toBe(0);

      const retry = await withMigrationAdvisoryLock(
        client,
        () => bootstrapMigrationState(client, [first, second], reference),
        reference
      );
      expect(retry.trustOnFirstUseCount).toBe(2);
      expect(retry.applied).toHaveLength(2);
    } finally {
      client.release();
    }
  });

  it('rejects a changed migration instead of trusting a non-null checksum again', async () => {
    const reference = newTrackingTable();
    const table = migrationTableSql(reference);
    const local = migration('001_immutable.sql', 'SELECT 1;');
    await query(`CREATE TABLE ${table} (
      name text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now(),
      checksum text
    )`);
    await query(`INSERT INTO ${table} (name, checksum) VALUES ($1, $2)`, [local.name, 'wrong']);

    const client = await getClient();
    try {
      await expect(withMigrationAdvisoryLock(
        client,
        () => bootstrapMigrationState(client, [local], reference),
        reference
      )).rejects.toThrow(`Migration checksum mismatch for ${local.name}`);
    } finally {
      client.release();
    }
  });

  it('serializes concurrent bootstraps with the advisory lock', async () => {
    const reference = newTrackingTable();
    const table = migrationTableSql(reference);
    const local = [migration('001_concurrent.sql', 'SELECT 1;')];
    await query(`CREATE TABLE ${table} (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    await query(`INSERT INTO ${table} (name) VALUES ($1)`, [local[0].name]);

    const firstClient = await getClient();
    const secondClient = await getClient();
    try {
      const results = await Promise.all([firstClient, secondClient].map((client) =>
        withMigrationAdvisoryLock(
          client,
          () => bootstrapMigrationState(client, local, reference),
          reference
        )
      ));
      expect(results.map((result) => result.trustOnFirstUseCount).sort()).toEqual([0, 1]);
    } finally {
      firstClient.release();
      secondClient.release();
    }
  });

  it('hashes exact bytes deterministically', () => {
    expect(calculateMigrationChecksum(Buffer.from('SELECT 1;\n'))).toBe(
      calculateMigrationChecksum(Buffer.from('SELECT 1;\n'))
    );
    expect(calculateMigrationChecksum(Buffer.from('SELECT 1;\n'))).not.toBe(
      calculateMigrationChecksum(Buffer.from('SELECT 1;\r\n'))
    );
  });
});
