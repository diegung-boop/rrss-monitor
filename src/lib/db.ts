import pg from 'pg';
import { getEnv } from './env';

// Parse Postgres bigint (int8 / OID 20) as JavaScript numbers
pg.types.setTypeParser(pg.types.builtins.INT8, (val) => parseInt(val, 10));

let pool: pg.Pool | null = null;

/**
 * Get or create the PostgreSQL connection pool.
 */
export function getDbPool(): pg.Pool {
  if (pool) return pool;

  const env = getEnv();
  pool = new pg.Pool({
    connectionString: env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
    // Optimal pool configuration for serverless/edge-like environments
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
  });

  return pool;
}

/**
 * Execute a query with the pool.
 */
export async function query<T extends pg.QueryResultRow = any>(
  text: string,
  params?: any[]
): Promise<pg.QueryResult<T>> {
  const p = getDbPool();
  return p.query<T>(text, params);
}

/**
 * Get a client from the pool to execute transactions.
 */
export async function getClient(): Promise<pg.PoolClient> {
  const p = getDbPool();
  return p.connect();
}
