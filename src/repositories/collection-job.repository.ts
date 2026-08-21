import { query, getClient } from '../lib/db';
import type { CollectionJobStatus } from '../domain/job-lifecycle';

export interface CollectionJobRecord {
  id: string;
  workspace_id: string;
  source_id: string;
  job_type: 'profile' | 'posts' | 'comments' | 'full';
  status: CollectionJobStatus;
  target_identifier: string | null;
  input_params: Record<string, any>;
  provider: string | null;
  provider_run_id: string | null;
  result_summary: Record<string, any> | null;
  retry_count: number;
  max_retries: number;
  error_message: string | null;
  scheduled_at: Date | null;
  started_at: Date | null;
  completed_at: Date | null;
  next_attempt_at: Date | null;
  last_transition_at: Date;
  terminal_reason_code: string | null;
  created_at: Date;
}

export class CollectionJobRepository {
  /**
   * Create a new pending job.
   */
  async create(job: Partial<CollectionJobRecord>): Promise<CollectionJobRecord> {
    const sql = `
      INSERT INTO collection_jobs (
        workspace_id,
        source_id,
        job_type,
        status,
        target_identifier,
        input_params,
        max_retries
      ) VALUES ($1, $2, $3, 'pending', $4, $5, $6)
      RETURNING *;
    `;

    const res = await query<CollectionJobRecord>(sql, [
      job.workspace_id,
      job.source_id,
      job.job_type,
      job.target_identifier || null,
      job.input_params || {},
      job.max_retries ?? 3,
    ]);

    return res.rows[0];
  }

  /**
   * Find a job by ID.
   */
  async findById(id: string): Promise<CollectionJobRecord | null> {
    const res = await query<CollectionJobRecord>(
      'SELECT * FROM collection_jobs WHERE id = $1',
      [id]
    );
    return res.rows[0] || null;
  }

  /**
   * Find a job by provider run ID (e.g., Apify runId).
   */
  async findByProviderRunId(provider: string, runId: string): Promise<CollectionJobRecord | null> {
    const res = await query<CollectionJobRecord>(
      'SELECT * FROM collection_jobs WHERE provider = $1 AND provider_run_id = $2',
      [provider, runId]
    );
    return res.rows[0] || null;
  }

  /**
   * Lock a job row for update during state transitions (concurrency protection).
   * Must be run within a client connection holding a transaction.
   */
  async lockForUpdate(client: any, id: string): Promise<CollectionJobRecord | null> {
    const res = await client.query(
      'SELECT * FROM collection_jobs WHERE id = $1 FOR UPDATE',
      [id]
    );
    return res.rows[0] || null;
  }

  /**
   * Update job properties.
   */
  async update(id: string, updates: Partial<CollectionJobRecord>): Promise<CollectionJobRecord> {
    return this.updateWithClient(null, id, updates);
  }

  async updateWithClient(
    client: any | null,
    id: string,
    updates: Partial<CollectionJobRecord>
  ): Promise<CollectionJobRecord> {
    const execute = client?.query.bind(client) ?? query;
    const keys = Object.keys(updates);
    if (keys.length === 0) {
      const res = await execute('SELECT * FROM collection_jobs WHERE id = $1', [id]);
      return res.rows[0];
    }

    const setClauses = keys.map((key, index) => `"${key}" = $${index + 2}`).join(', ');
    const sql = `
      UPDATE collection_jobs
      SET ${setClauses}
      WHERE id = $1
      RETURNING *;
    `;

    const values = [id, ...keys.map(k => (updates as any)[k])];
    const res = await execute(sql, values);
    return res.rows[0];
  }
}
