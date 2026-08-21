import { query } from '../lib/db';
import { logger } from '../lib/logger';

export interface RawPayloadInput {
  collectionJobId: string;
  sourceId: string;
  externalId: string | null;
  contentType: 'profile' | 'post' | 'comment' | 'unknown';
  payload: Record<string, unknown>;
}

export interface RawPayloadRecord {
  id: string;
  collection_job_id: string;
  source_id: string;
  external_id: string | null;
  content_type: string;
  payload: any;
  is_processed: boolean;
  processing_error: string | null;
  collected_at: Date;
}

export class RawPayloadRepository {
  /**
   * Save a raw payload item. Uses UPSERT with ON CONFLICT DO NOTHING
   * to ensure idempotency within the same collection job.
   */
  async save(input: RawPayloadInput): Promise<{ id: string | null; status: 'inserted' | 'skipped' | 'failed'; error?: string }> {
    const sql = `
      INSERT INTO raw_payloads (
        collection_job_id,
        source_id,
        external_id,
        content_type,
        payload
      ) VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (collection_job_id, source_id, external_id) DO NOTHING
      RETURNING id;
    `;

    try {
      const res = await query<{ id: string }>(sql, [
        input.collectionJobId,
        input.sourceId,
        input.externalId,
        input.contentType,
        input.payload,
      ]);

      if (res.rowCount && res.rowCount > 0 && res.rows[0]) {
        return { id: res.rows[0].id, status: 'inserted' };
      } else {
        // If rowCount is 0, it means the ON CONFLICT clause triggered and skipped the insert.
        return { id: null, status: 'skipped' };
      }
    } catch (err: any) {
      logger.error('raw_payload.save.failed', {
        jobId: input.collectionJobId,
        sourceId: input.sourceId,
        externalId: input.externalId,
        error: err.message,
      });
      return { id: null, status: 'failed', error: err.message };
    }
  }

  /**
   * Batch save raw payloads. Inserts them individually (or in a way that handles partial failures)
   * to satisfy the resilience requirement (one failing item does not abort the whole collection).
   */
  async saveBatch(inputs: RawPayloadInput[]): Promise<{
    insertedCount: number;
    skippedCount: number;
    failedCount: number;
    errors: { externalId: string | null; error: string }[];
  }> {
    let insertedCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    const errors: { externalId: string | null; error: string }[] = [];

    // Process items in parallel but catch errors on individual basis
    const promises = inputs.map(async (input) => {
      const res = await this.save(input);
      if (res.status === 'inserted') {
        insertedCount++;
      } else if (res.status === 'skipped') {
        skippedCount++;
      } else {
        failedCount++;
        errors.push({ externalId: input.externalId, error: res.error || 'Unknown database error' });
      }
    });

    await Promise.all(promises);

    return {
      insertedCount,
      skippedCount,
      failedCount,
      errors,
    };
  }

  /**
   * Find raw payloads for a job.
   */
  async findByJobId(jobId: string): Promise<RawPayloadRecord[]> {
    const res = await query<RawPayloadRecord>(
      'SELECT * FROM raw_payloads WHERE collection_job_id = $1 ORDER BY collected_at ASC',
      [jobId]
    );
    return res.rows;
  }
}
