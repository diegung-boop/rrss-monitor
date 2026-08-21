import { query, getClient } from '../lib/db';
import { logger } from '../lib/logger';

export interface MetricSnapshotInput {
  sourceId: string;
  entityType: 'actor' | 'content' | 'interaction';
  entityId: string;
  metricName: 'followers' | 'following' | 'posts_count' | 'likes' | 'comments_count' | 'views' | 'shares';
  value: number | null;
  collectionJobId: string | null;
}

export interface MetricSnapshotRecord {
  id: string;
  source_id?: string;
  sourceId?: string;
  entity_type?: string;
  entityType?: string;
  entity_id?: string;
  entityId?: string;
  metric_name?: string;
  metricName?: string;
  value: number;
  previous_value: number | null;
  collection_job_id?: string | null;
  collectionJobId?: string | null;
  captured_at: Date;
}

export class MetricSnapshotRepository {
  /**
   * Records a metric snapshot using change-only detection with advisory locks to prevent race conditions.
   *
   * Logic:
   * 1. If value is null, ignore (do not record snapshot and do not treat as 0).
   * 2. Start a transaction and acquire an advisory lock on the entity/metric identifier.
   * 3. Find the last snapshot for this entity + metric.
   * 4. If no last snapshot exists (initial observation), insert it with previous_value = null.
   * 5. If last snapshot exists and value differs, insert it with previous_value = last_value.
   * 6. Commit the transaction (releasing the advisory lock).
   */
  async recordChange(input: MetricSnapshotInput): Promise<{ id: string | null; status: 'inserted' | 'ignored' | 'failed'; error?: string }> {
    if (input.value === null || input.value === undefined) {
      return { id: null, status: 'ignored' };
    }

    const client = await getClient();
    try {
      await client.query('BEGIN');

      // Create a unique key for the entity/metric and lock it at transaction level
      const lockKey = `${input.entityType}:${input.entityId}:${input.metricName}`;
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [lockKey]);

      // Find the most recent snapshot for this metric inside the lock
      const lastSnapshotRes = await client.query<{ value: number }>(
        `SELECT value FROM metric_snapshots
         WHERE entity_type = $1 AND entity_id = $2 AND metric_name = $3
         ORDER BY captured_at DESC LIMIT 1`,
        [input.entityType, input.entityId, input.metricName]
      );

      const lastSnapshot = lastSnapshotRes.rows[0];
      let id: string | null = null;
      let status: 'inserted' | 'ignored' = 'ignored';

      if (!lastSnapshot) {
        // Initial observation: Insert snapshot
        const insertSql = `
          INSERT INTO metric_snapshots (
            source_id, entity_type, entity_id, metric_name, value, previous_value, collection_job_id
          ) VALUES ($1, $2, $3, $4, $5, NULL, $6)
          RETURNING id;
        `;
        const insertRes = await client.query<{ id: string }>(insertSql, [
          input.sourceId,
          input.entityType,
          input.entityId,
          input.metricName,
          input.value,
          input.collectionJobId,
        ]);
        id = insertRes.rows[0].id;
        status = 'inserted';
      } else if (lastSnapshot.value !== input.value) {
        // Value changed: Insert snapshot
        const insertSql = `
          INSERT INTO metric_snapshots (
            source_id, entity_type, entity_id, metric_name, value, previous_value, collection_job_id
          ) VALUES ($1, $2, $3, $4, $5, $6, $7)
          RETURNING id;
        `;
        const insertRes = await client.query<{ id: string }>(insertSql, [
          input.sourceId,
          input.entityType,
          input.entityId,
          input.metricName,
          input.value,
          lastSnapshot.value,
          input.collectionJobId,
        ]);
        id = insertRes.rows[0].id;
        status = 'inserted';
      }

      await client.query('COMMIT');
      return { id, status };
    } catch (err: any) {
      await client.query('ROLLBACK').catch(() => {});
      logger.error('metric_snapshot.recordChange.failed', {
        entityType: input.entityType,
        entityId: input.entityId,
        metricName: input.metricName,
        value: input.value,
        error: err.message,
      });
      return { id: null, status: 'failed', error: err.message };
    } finally {
      client.release();
    }
  }

  /**
   * Find snapshots for a specific entity.
   */
  async findByEntity(entityType: string, entityId: string): Promise<MetricSnapshotRecord[]> {
    const res = await query<any>(
      `SELECT * FROM metric_snapshots
       WHERE entity_type = $1 AND entity_id = $2
       ORDER BY captured_at ASC`,
      [entityType, entityId]
    );
    return res.rows;
  }
}
