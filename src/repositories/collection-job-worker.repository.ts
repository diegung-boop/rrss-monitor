import type { PoolClient } from 'pg';
import { query } from '../lib/db';
import type { CollectionJobRecord } from './collection-job.repository';

export interface LockedAttemptCandidate {
  jobId: string;
  attemptId: string;
}

export interface WorkerBacklogMetrics {
  jobsByStatus: Record<string, number>;
  eligiblePending: number;
  expiredDispatching: number;
  eligibleProviderReconciliation: number;
  eligibleProcessing: number;
}

/** Postgres work queues. Every batch claim uses row locks plus SKIP LOCKED. */
export class CollectionJobWorkerRepository {
  async lockEligiblePendingJobs(
    client: PoolClient,
    provider: string,
    limit: number,
    workspaceIds?: string[]
  ): Promise<CollectionJobRecord[]> {
    const result = await client.query<CollectionJobRecord>(`
      SELECT job.*
      FROM collection_jobs job
      WHERE job.status = 'pending'
        AND (job.next_attempt_at IS NULL OR job.next_attempt_at <= now())
        AND (job.provider IS NULL OR job.provider = $1)
        AND ($3::uuid[] IS NULL OR job.workspace_id = ANY($3::uuid[]))
      ORDER BY job.next_attempt_at NULLS FIRST, job.created_at, job.id
      LIMIT $2
      FOR UPDATE OF job SKIP LOCKED
    `, [provider, limit, workspaceIds ?? null]);
    return result.rows;
  }

  async lockExpiredDispatching(
    client: PoolClient,
    provider: string,
    limit: number,
    workspaceIds?: string[]
  ): Promise<LockedAttemptCandidate[]> {
    const result = await client.query<{ job_id: string; attempt_id: string }>(`
      SELECT job.id AS job_id, attempt.id AS attempt_id
      FROM collection_jobs job
      JOIN collection_job_attempts attempt ON attempt.collection_job_id = job.id
      WHERE job.status = 'dispatching'
        AND attempt.status = 'dispatching'
        AND attempt.provider = $1
        AND attempt.lease_expires_at <= now()
        AND ($3::uuid[] IS NULL OR job.workspace_id = ANY($3::uuid[]))
      ORDER BY attempt.lease_expires_at, attempt.id
      LIMIT $2
      FOR UPDATE OF job, attempt SKIP LOCKED
    `, [provider, limit, workspaceIds ?? null]);
    return result.rows.map((row) => ({ jobId: row.job_id, attemptId: row.attempt_id }));
  }

  async lockProviderReconciliation(
    client: PoolClient,
    provider: string,
    fallbackCutoff: Date,
    limit: number,
    workspaceIds?: string[]
  ): Promise<LockedAttemptCandidate[]> {
    const result = await client.query<{ job_id: string; attempt_id: string }>(`
      SELECT job.id AS job_id, attempt.id AS attempt_id
      FROM collection_jobs job
      JOIN collection_job_attempts attempt ON attempt.collection_job_id = job.id
      WHERE job.status IN ('dispatched', 'running')
        AND attempt.status IN ('dispatched', 'running')
        AND attempt.provider = $1
        AND attempt.provider_run_id IS NOT NULL
        AND (attempt.lease_expires_at IS NULL OR attempt.lease_expires_at <= now())
        AND (
          attempt.next_action_at <= now()
          OR (
            attempt.next_action_at IS NULL
            AND COALESCE(attempt.dispatched_at, attempt.updated_at) <= $2
          )
        )
        AND ($4::uuid[] IS NULL OR job.workspace_id = ANY($4::uuid[]))
      ORDER BY attempt.next_action_at NULLS FIRST, attempt.dispatched_at, attempt.id
      LIMIT $3
      FOR UPDATE OF job, attempt SKIP LOCKED
    `, [provider, fallbackCutoff, limit, workspaceIds ?? null]);
    return result.rows.map((row) => ({ jobId: row.job_id, attemptId: row.attempt_id }));
  }

  async lockEligibleProcessing(
    client: PoolClient,
    provider: string,
    limit: number,
    workspaceIds?: string[]
  ): Promise<LockedAttemptCandidate[]> {
    const result = await client.query<{ job_id: string; attempt_id: string }>(`
      SELECT job.id AS job_id, attempt.id AS attempt_id
      FROM collection_jobs job
      JOIN collection_job_attempts attempt ON attempt.collection_job_id = job.id
      WHERE job.status = 'processing'
        AND attempt.status = 'processing'
        AND attempt.provider = $1
        AND (attempt.lease_expires_at IS NULL OR attempt.lease_expires_at <= now())
        AND (attempt.next_action_at IS NULL OR attempt.next_action_at <= now())
        AND ($3::uuid[] IS NULL OR job.workspace_id = ANY($3::uuid[]))
      ORDER BY attempt.next_action_at NULLS FIRST, attempt.processing_started_at, attempt.id
      LIMIT $2
      FOR UPDATE OF job, attempt SKIP LOCKED
    `, [provider, limit, workspaceIds ?? null]);
    return result.rows.map((row) => ({ jobId: row.job_id, attemptId: row.attempt_id }));
  }

  async getBacklogMetrics(
    provider: string,
    fallbackCutoff: Date,
    workspaceIds?: string[]
  ): Promise<WorkerBacklogMetrics> {
    const [statuses, counts] = await Promise.all([
      query<{ status: string; count: number }>(`
        SELECT status, count(*)::int AS count
        FROM collection_jobs
        WHERE ($1::uuid[] IS NULL OR workspace_id = ANY($1::uuid[]))
        GROUP BY status
        ORDER BY status
      `, [workspaceIds ?? null]),
      query<{
        eligible_pending: number;
        expired_dispatching: number;
        eligible_provider_reconciliation: number;
        eligible_processing: number;
      }>(`
        SELECT
          (
            SELECT count(*)::int FROM collection_jobs job
            WHERE job.status = 'pending'
              AND (job.next_attempt_at IS NULL OR job.next_attempt_at <= now())
              AND (job.provider IS NULL OR job.provider = $1)
              AND ($3::uuid[] IS NULL OR job.workspace_id = ANY($3::uuid[]))
          ) AS eligible_pending,
          (
            SELECT count(*)::int
            FROM collection_job_attempts attempt
            JOIN collection_jobs job ON job.id = attempt.collection_job_id
            WHERE job.status = 'dispatching'
              AND attempt.status = 'dispatching'
              AND attempt.provider = $1
              AND attempt.lease_expires_at <= now()
              AND ($3::uuid[] IS NULL OR job.workspace_id = ANY($3::uuid[]))
          ) AS expired_dispatching,
          (
            SELECT count(*)::int
            FROM collection_job_attempts attempt
            JOIN collection_jobs job ON job.id = attempt.collection_job_id
            WHERE job.status IN ('dispatched', 'running')
              AND attempt.status IN ('dispatched', 'running')
              AND attempt.provider = $1
              AND attempt.provider_run_id IS NOT NULL
              AND (attempt.lease_expires_at IS NULL OR attempt.lease_expires_at <= now())
              AND (
                attempt.next_action_at <= now()
                OR (attempt.next_action_at IS NULL AND COALESCE(attempt.dispatched_at, attempt.updated_at) <= $2)
              )
              AND ($3::uuid[] IS NULL OR job.workspace_id = ANY($3::uuid[]))
          ) AS eligible_provider_reconciliation,
          (
            SELECT count(*)::int
            FROM collection_job_attempts attempt
            JOIN collection_jobs job ON job.id = attempt.collection_job_id
            WHERE job.status = 'processing'
              AND attempt.status = 'processing'
              AND attempt.provider = $1
              AND (attempt.lease_expires_at IS NULL OR attempt.lease_expires_at <= now())
              AND (attempt.next_action_at IS NULL OR attempt.next_action_at <= now())
              AND ($3::uuid[] IS NULL OR job.workspace_id = ANY($3::uuid[]))
          ) AS eligible_processing
      `, [provider, fallbackCutoff, workspaceIds ?? null]),
    ]);
    return {
      jobsByStatus: Object.fromEntries(statuses.rows.map((row) => [row.status, row.count])),
      eligiblePending: counts.rows[0].eligible_pending,
      expiredDispatching: counts.rows[0].expired_dispatching,
      eligibleProviderReconciliation: counts.rows[0].eligible_provider_reconciliation,
      eligibleProcessing: counts.rows[0].eligible_processing,
    };
  }
}
