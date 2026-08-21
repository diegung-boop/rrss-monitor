import type { PoolClient } from 'pg';
import { query } from '../lib/db';

export interface CollectionJobEventRecord {
  id: string;
  collection_job_id: string;
  attempt_id: string | null;
  event_type: string;
  event_key: string | null;
  stage: string | null;
  from_status: string | null;
  to_status: string | null;
  details: Record<string, unknown>;
  created_at: Date;
}

export interface CreateJobEventInput {
  collectionJobId: string;
  attemptId?: string | null;
  eventType: string;
  eventKey?: string | null;
  stage?: string | null;
  fromStatus?: string | null;
  toStatus?: string | null;
  details?: Record<string, unknown>;
  createdAt?: Date;
}

/** Append-only repository: intentionally exposes INSERT and reads, never UPDATE. */
export class CollectionJobEventRepository {
  async insert(
    input: CreateJobEventInput,
    client?: PoolClient
  ): Promise<CollectionJobEventRecord | null> {
    const sql = `
      INSERT INTO collection_job_events (
        collection_job_id,
        attempt_id,
        event_type,
        event_key,
        stage,
        from_status,
        to_status,
        details,
        created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, COALESCE($9, now()))
      ON CONFLICT (event_key) WHERE event_key IS NOT NULL DO NOTHING
      RETURNING *
    `;
    const values = [
      input.collectionJobId,
      input.attemptId ?? null,
      input.eventType,
      input.eventKey ?? null,
      input.stage ?? null,
      input.fromStatus ?? null,
      input.toStatus ?? null,
      input.details ?? {},
      input.createdAt ?? null,
    ];
    const result = client
      ? await client.query<CollectionJobEventRecord>(sql, values)
      : await query<CollectionJobEventRecord>(sql, values);
    return result.rows[0] ?? null;
  }

  async findByJobId(jobId: string): Promise<CollectionJobEventRecord[]> {
    const result = await query<CollectionJobEventRecord>(`
      SELECT *
      FROM collection_job_events
      WHERE collection_job_id = $1
      ORDER BY created_at, id
    `, [jobId]);
    return result.rows;
  }
}
