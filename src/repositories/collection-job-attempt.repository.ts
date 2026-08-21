import type { PoolClient } from 'pg';
import { query } from '../lib/db';
import type {
  CollectionJobAttemptRecord,
  CollectionJobAttemptStatus,
} from '../domain/job-lifecycle';

export interface CreateAttemptInput {
  collectionJobId: string;
  attemptNumber: number;
  status: CollectionJobAttemptStatus;
  provider: string;
  leaseOwner?: string;
  leaseToken?: string;
  leaseExpiresAt?: Date;
  dispatchStartedAt?: Date;
  metadata?: Record<string, unknown>;
}

export class CollectionJobAttemptRepository {
  async create(client: PoolClient, input: CreateAttemptInput): Promise<CollectionJobAttemptRecord> {
    const result = await client.query<CollectionJobAttemptRecord>(`
      INSERT INTO collection_job_attempts (
        collection_job_id,
        attempt_number,
        status,
        provider,
        lease_owner,
        lease_token,
        lease_expires_at,
        dispatch_started_at,
        metadata
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      RETURNING *
    `, [
      input.collectionJobId,
      input.attemptNumber,
      input.status,
      input.provider,
      input.leaseOwner ?? null,
      input.leaseToken ?? null,
      input.leaseExpiresAt ?? null,
      input.dispatchStartedAt ?? null,
      input.metadata ?? {},
    ]);
    return result.rows[0];
  }

  async nextAttemptNumber(client: PoolClient, jobId: string): Promise<number> {
    const result = await client.query<{ next_number: number }>(`
      SELECT COALESCE(MAX(attempt_number), 0)::int + 1 AS next_number
      FROM collection_job_attempts
      WHERE collection_job_id = $1
    `, [jobId]);
    return result.rows[0].next_number;
  }

  async findById(id: string): Promise<CollectionJobAttemptRecord | null> {
    const result = await query<CollectionJobAttemptRecord>(
      'SELECT * FROM collection_job_attempts WHERE id = $1',
      [id]
    );
    return result.rows[0] ?? null;
  }

  async findByProviderRunId(
    provider: string,
    providerRunId: string
  ): Promise<CollectionJobAttemptRecord | null> {
    const result = await query<CollectionJobAttemptRecord>(`
      SELECT *
      FROM collection_job_attempts
      WHERE provider = $1 AND provider_run_id = $2
    `, [provider, providerRunId]);
    return result.rows[0] ?? null;
  }

  async findByIdWithClient(
    client: PoolClient,
    id: string
  ): Promise<CollectionJobAttemptRecord | null> {
    const result = await client.query<CollectionJobAttemptRecord>(`
      SELECT * FROM collection_job_attempts WHERE id = $1
    `, [id]);
    return result.rows[0] ?? null;
  }

  async findByProviderRunIdWithClient(
    client: PoolClient,
    provider: string,
    providerRunId: string
  ): Promise<CollectionJobAttemptRecord | null> {
    const result = await client.query<CollectionJobAttemptRecord>(`
      SELECT *
      FROM collection_job_attempts
      WHERE provider = $1 AND provider_run_id = $2
    `, [provider, providerRunId]);
    return result.rows[0] ?? null;
  }

  async lockById(client: PoolClient, id: string): Promise<CollectionJobAttemptRecord | null> {
    const result = await client.query<CollectionJobAttemptRecord>(`
      SELECT * FROM collection_job_attempts WHERE id = $1 FOR UPDATE
    `, [id]);
    return result.rows[0] ?? null;
  }

  async lockByProviderRunId(
    client: PoolClient,
    provider: string,
    providerRunId: string
  ): Promise<CollectionJobAttemptRecord | null> {
    const result = await client.query<CollectionJobAttemptRecord>(`
      SELECT *
      FROM collection_job_attempts
      WHERE provider = $1 AND provider_run_id = $2
      FOR UPDATE
    `, [provider, providerRunId]);
    return result.rows[0] ?? null;
  }

  async update(
    client: PoolClient,
    id: string,
    updates: Partial<CollectionJobAttemptRecord>
  ): Promise<CollectionJobAttemptRecord> {
    const entries = Object.entries(updates);
    if (entries.length === 0) {
      const existing = await this.lockById(client, id);
      if (!existing) throw new Error(`Attempt not found: ${id}`);
      return existing;
    }

    const assignments = entries.map(([key], index) => `"${key}" = $${index + 2}`);
    const result = await client.query<CollectionJobAttemptRecord>(`
      UPDATE collection_job_attempts
      SET ${assignments.join(', ')}
      WHERE id = $1
      RETURNING *
    `, [id, ...entries.map(([, value]) => value)]);
    if (!result.rows[0]) throw new Error(`Attempt not found: ${id}`);
    return result.rows[0];
  }

  async updateWithDispatchFence(
    client: PoolClient,
    id: string,
    leaseToken: string,
    updates: Partial<CollectionJobAttemptRecord>
  ): Promise<CollectionJobAttemptRecord | null> {
    const entries = Object.entries(updates);
    if (entries.length === 0) throw new Error('Fenced update requires at least one field');
    const assignments = entries.map(([key], index) => `"${key}" = $${index + 3}`);
    const result = await client.query<CollectionJobAttemptRecord>(`
      UPDATE collection_job_attempts
      SET ${assignments.join(', ')}
      WHERE id = $1
        AND lease_token = $2
        AND lease_expires_at > now()
        AND status = 'dispatching'
      RETURNING *
    `, [id, leaseToken, ...entries.map(([, value]) => value)]);
    return result.rows[0] ?? null;
  }

  async claimProcessing(
    client: PoolClient,
    id: string,
    leaseOwner: string,
    leaseToken: string,
    leaseExpiresAt: Date,
    now: Date
  ): Promise<CollectionJobAttemptRecord | null> {
    const result = await client.query<CollectionJobAttemptRecord>(`
      UPDATE collection_job_attempts
      SET lease_owner = $2,
          lease_token = $3,
          lease_expires_at = $4,
          heartbeat_at = $5,
          processing_started_at = COALESCE(processing_started_at, $5),
          processing_stage = COALESCE(processing_stage, 'provider_results')
      WHERE id = $1
        AND status = 'processing'
        AND (next_action_at IS NULL OR next_action_at <= $5)
        AND (lease_expires_at IS NULL OR lease_expires_at <= $5)
      RETURNING *
    `, [id, leaseOwner, leaseToken, leaseExpiresAt, now]);
    return result.rows[0] ?? null;
  }

  async updateWithProcessingFence(
    client: PoolClient,
    id: string,
    leaseToken: string,
    updates: Partial<CollectionJobAttemptRecord>
  ): Promise<CollectionJobAttemptRecord | null> {
    const entries = Object.entries(updates);
    if (entries.length === 0) throw new Error('Fenced update requires at least one field');
    const assignments = entries.map(([key], index) => `"${key}" = $${index + 3}`);
    const result = await client.query<CollectionJobAttemptRecord>(`
      UPDATE collection_job_attempts
      SET ${assignments.join(', ')}
      WHERE id = $1
        AND lease_token = $2
        AND lease_expires_at > now()
        AND status = 'processing'
      RETURNING *
    `, [id, leaseToken, ...entries.map(([, value]) => value)]);
    return result.rows[0] ?? null;
  }

  async updateWithReconciliationFence(
    client: PoolClient,
    id: string,
    leaseToken: string,
    updates: Partial<CollectionJobAttemptRecord>
  ): Promise<CollectionJobAttemptRecord | null> {
    const entries = Object.entries(updates);
    if (entries.length === 0) throw new Error('Fenced update requires at least one field');
    const assignments = entries.map(([key], index) => `"${key}" = $${index + 3}`);
    const result = await client.query<CollectionJobAttemptRecord>(`
      UPDATE collection_job_attempts
      SET ${assignments.join(', ')}
      WHERE id = $1
        AND lease_token = $2
        AND lease_expires_at > now()
        AND status IN ('dispatched', 'running')
      RETURNING *
    `, [id, leaseToken, ...entries.map(([, value]) => value)]);
    return result.rows[0] ?? null;
  }
}
