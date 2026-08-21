import { query } from '../lib/db';
import { logger } from '../lib/logger';
import type { RawContentType } from '../domain/raw-processing';

export interface RawPayloadInput {
  collectionJobId: string;
  collectionJobAttemptId: string;
  sourceId: string;
  externalId: string | null;
  dedupeKey: string;
  contentType: RawContentType;
  payload: Record<string, unknown>;
}

export interface RawPayloadRecord {
  id: string;
  collection_job_id: string;
  collection_job_attempt_id: string;
  source_id: string;
  external_id: string | null;
  dedupe_key: string;
  content_type: string;
  payload: any;
  is_processed: boolean;
  processing_error: string | null;
  processed_at: Date | null;
  processing_attempts: number;
  collected_at: Date;
}

export class RawPayloadRepository {
  /**
   * Save a raw payload item. Uses UPSERT with ON CONFLICT DO NOTHING
   * to ensure idempotency within the same immutable attempt.
   */
  async save(input: RawPayloadInput): Promise<{ id: string | null; status: 'inserted' | 'skipped' | 'failed'; error?: string }> {
    const sql = `
      INSERT INTO raw_payloads (
        collection_job_id,
        collection_job_attempt_id,
        source_id,
        external_id,
        dedupe_key,
        content_type,
        payload
      ) VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (collection_job_attempt_id, dedupe_key) DO NOTHING
      RETURNING id;
    `;

    try {
      const res = await query<{ id: string }>(sql, [
        input.collectionJobId,
        input.collectionJobAttemptId,
        input.sourceId,
        input.externalId,
        input.dedupeKey,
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
        attemptId: input.collectionJobAttemptId,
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

  async findByAttemptId(attemptId: string): Promise<RawPayloadRecord[]> {
    const res = await query<RawPayloadRecord>(`
      SELECT *
      FROM raw_payloads
      WHERE collection_job_attempt_id = $1
      ORDER BY
        CASE content_type
          WHEN 'profile' THEN 1
          WHEN 'post' THEN 2
          WHEN 'comment' THEN 3
          ELSE 4
        END,
        collected_at,
        id
    `, [attemptId]);
    return res.rows;
  }

  async beginProcessing(rawId: string, attemptId: string): Promise<RawPayloadRecord | null> {
    const res = await query<RawPayloadRecord>(`
      UPDATE raw_payloads
      SET processing_attempts = processing_attempts + 1,
          processing_error = NULL
      WHERE id = $1
        AND collection_job_attempt_id = $2
        AND is_processed = false
      RETURNING *
    `, [rawId, attemptId]);
    return res.rows[0] ?? null;
  }

  async markProcessed(rawId: string, attemptId: string): Promise<void> {
    await query(`
      UPDATE raw_payloads
      SET is_processed = true,
          processing_error = NULL,
          processed_at = now()
      WHERE id = $1 AND collection_job_attempt_id = $2
    `, [rawId, attemptId]);
  }

  async markFailed(rawId: string, attemptId: string, error: string): Promise<void> {
    await query(`
      UPDATE raw_payloads
      SET is_processed = false,
          processing_error = $3,
          processed_at = NULL
      WHERE id = $1 AND collection_job_attempt_id = $2
    `, [rawId, attemptId, error]);
  }
}
