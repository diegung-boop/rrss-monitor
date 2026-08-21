import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CollectorProvider, CollectionResult, CollectionStatus } from '../collectors/types.js';
import { query } from '../lib/db.js';
import { CollectionJobRepository } from '../repositories/collection-job.repository.js';
import { CollectionJobAttemptRepository } from '../repositories/collection-job-attempt.repository.js';
import { CollectionJobEventRepository } from '../repositories/collection-job-event.repository.js';
import { CollectionJobWorkerRepository } from '../repositories/collection-job-worker.repository.js';
import { CollectionJobWorkerService } from '../services/collection-job-worker.service.js';
import { JobLifecycleService } from '../services/job-lifecycle.service.js';
import { JobOrchestratorService } from '../services/job-orchestrator.service.js';

describe('M7-D Postgres-backed collection worker', () => {
  vi.setConfig({ testTimeout: 90_000 });

  let organizationIds: string[] = [];
  let workspaceIds: string[] = [];
  let sourceIds: string[] = [];
  let sequence = 0;
  const jobRepo = new CollectionJobRepository();
  const startRun = vi.fn();
  const getStatus = vi.fn();
  const fetchResults = vi.fn();
  const collector: CollectorProvider = {
    provider: 'm7_d_provider',
    startRun,
    getStatus,
    fetchResults,
    collect: vi.fn(),
  };

  beforeAll(async () => {
    for (const tenant of [1, 2]) {
      const organization = await query<{ id: string }>(`
        INSERT INTO organizations (name, slug)
        VALUES ($1, $2) RETURNING id
      `, [`M7-D Worker Org ${tenant}`, `m7-d-worker-${tenant}-${Date.now()}`]);
      organizationIds.push(organization.rows[0].id);
      const workspace = await query<{ id: string }>(`
        INSERT INTO workspaces (organization_id, name, slug)
        VALUES ($1, $2, $3) RETURNING id
      `, [organization.rows[0].id, `M7-D Worker Workspace ${tenant}`, `m7-d-worker-${tenant}`]);
      workspaceIds.push(workspace.rows[0].id);
      const source = await query<{ id: string }>(`
        INSERT INTO sources (workspace_id, type, name)
        VALUES ($1, 'instagram', $2) RETURNING id
      `, [workspace.rows[0].id, `M7-D Worker Source ${tenant}`]);
      sourceIds.push(source.rows[0].id);
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    startRun.mockImplementation(async (request: { attemptId?: string }) => ({
      provider: collector.provider,
      providerRunId: `run-${request.attemptId}`,
    }));
    getStatus.mockResolvedValue('running');
    fetchResults.mockImplementation(async (providerRunId: string): Promise<CollectionResult> => ({
      provider: collector.provider,
      providerRunId,
      status: 'completed',
      itemCount: 0,
      items: [],
    }));
  });

  afterAll(async () => {
    if (organizationIds.length > 0) {
      await query('DELETE FROM organizations WHERE id = ANY($1::uuid[])', [organizationIds]);
    }
  });

  function harness(scope = workspaceIds) {
    const lifecycle = new JobLifecycleService(
      jobRepo,
      new CollectionJobAttemptRepository(),
      new CollectionJobEventRepository(),
      {
        dispatchLeaseMs: 30_000,
        processingLeaseMs: 30_000,
        reconciliationLeaseMs: 30_000,
        providerPollIntervalMs: 60_000,
        providerReconcileGraceMs: 0,
      }
    );
    const orchestrator = new JobOrchestratorService(
      collector,
      jobRepo,
      undefined,
      undefined,
      lifecycle
    );
    const worker = new CollectionJobWorkerService(
      collector,
      lifecycle,
      orchestrator,
      new CollectionJobWorkerRepository(),
      { batchSize: 20, maxRunMs: 60_000, reconcileGraceMs: 0, workspaceIds: scope }
    );
    return { lifecycle, orchestrator, worker };
  }

  async function createJob(tenant = 0, jobType: 'profile' | 'posts' | 'comments' | 'full' = 'posts') {
    sequence += 1;
    return jobRepo.create({
      workspace_id: workspaceIds[tenant],
      source_id: sourceIds[tenant],
      job_type: jobType,
      target_identifier: `m7d_${tenant}_${Date.now()}_${sequence}`,
    });
  }

  async function expireLease(attemptId: string) {
    await query(`
      UPDATE collection_job_attempts
      SET lease_expires_at = now() - interval '1 second'
      WHERE id = $1
    `, [attemptId]);
  }

  async function makeReconciliationEligible(attemptId: string) {
    await query(`
      UPDATE collection_job_attempts
      SET next_action_at = now() - interval '1 second',
          lease_owner = NULL,
          lease_token = NULL,
          lease_expires_at = NULL
      WHERE id = $1
    `, [attemptId]);
  }

  it('uses SKIP LOCKED so concurrent workers dispatch every job exactly once', async () => {
    const jobs = await Promise.all([
      createJob(0),
      createJob(0),
      createJob(1),
      createJob(1),
    ]);
    const first = harness();
    const second = harness();

    await Promise.all([first.worker.runOnce(), second.worker.runOnce()]);

    expect(startRun).toHaveBeenCalledTimes(jobs.length);
    const persisted = await query<{
      job_id: string;
      workspace_id: string;
      source_workspace_id: string;
      status: string;
      attempt_count: number;
    }>(`
      SELECT job.id AS job_id,
             job.workspace_id,
             source.workspace_id AS source_workspace_id,
             job.status,
             count(attempt.id)::int AS attempt_count
      FROM collection_jobs job
      JOIN sources source ON source.id = job.source_id
      LEFT JOIN collection_job_attempts attempt ON attempt.collection_job_id = job.id
      WHERE job.id = ANY($1::uuid[])
      GROUP BY job.id, source.workspace_id
      ORDER BY job.id
    `, [jobs.map((job) => job.id)]);
    expect(persisted.rows).toHaveLength(jobs.length);
    expect(persisted.rows.every((row) => (
      row.status === 'dispatched'
      && row.attempt_count === 1
      && row.workspace_id === row.source_workspace_id
    ))).toBe(true);
  });

  it('serializes scheduler and manual collection racing for the same pending job', async () => {
    const job = await createJob();
    const instance = harness([workspaceIds[0]]);

    await Promise.all([
      instance.worker.runOnce(),
      instance.orchestrator.dispatchJob(job.id),
    ]);

    expect(startRun).toHaveBeenCalledTimes(1);
    const attempts = await query<{ count: number }>(`
      SELECT count(*)::int AS count
      FROM collection_job_attempts WHERE collection_job_id = $1
    `, [job.id]);
    expect(attempts.rows[0].count).toBe(1);
    expect((await jobRepo.findById(job.id))?.status).toBe('dispatched');
  });

  it('recovers the same attempt after a crash that happened before the provider call', async () => {
    const job = await createJob();
    const instance = harness([workspaceIds[0]]);
    const abandonedClaim = await instance.lifecycle.claimDispatch(job.id, collector.provider, 'crashed-worker');
    expect(abandonedClaim).not.toBeNull();
    await expireLease(abandonedClaim!.attempt.id);

    const metrics = await instance.worker.runOnce();

    expect(metrics.dispatch.recovered).toBe(1);
    expect(metrics.dispatch.quarantinedAmbiguous).toBe(0);
    expect(startRun).toHaveBeenCalledTimes(1);
    const attempts = await query<{ id: string; status: string; provider_run_id: string }>(`
      SELECT id, status, provider_run_id
      FROM collection_job_attempts WHERE collection_job_id = $1
    `, [job.id]);
    expect(attempts.rows).toHaveLength(1);
    expect(attempts.rows[0]).toEqual(expect.objectContaining({
      id: abandonedClaim!.attempt.id,
      status: 'dispatched',
      provider_run_id: `run-${abandonedClaim!.attempt.id}`,
    }));
  });

  it('quarantines a crash after provider acceptance instead of risking redispatch', async () => {
    const job = await createJob();
    const instance = harness([workspaceIds[0]]);
    const claim = await instance.lifecycle.claimDispatch(job.id, collector.provider, 'accepted-crash-worker');
    expect(claim).not.toBeNull();
    const started = await instance.lifecycle.markDispatchCallStarted(claim!);
    await collector.startRun({
      sourceType: 'instagram',
      targetIdentifier: job.target_identifier ?? '',
      jobType: job.job_type,
      attemptId: started.attempt.id,
    });
    await expireLease(started.attempt.id);

    const metrics = await instance.worker.runOnce();

    expect(metrics.dispatch.quarantinedAmbiguous).toBe(1);
    expect(startRun).toHaveBeenCalledTimes(1);
    expect(await jobRepo.findById(job.id)).toEqual(expect.objectContaining({
      status: 'failed',
      terminal_reason_code: 'dispatch_ambiguous',
    }));
    const attempt = await new CollectionJobAttemptRepository().findById(started.attempt.id);
    expect(attempt).toEqual(expect.objectContaining({
      status: 'failed',
      failure_code: 'dispatch_ambiguous',
    }));
  });

  it('reconciles abandoned dispatched and running attempts through provider completion', async () => {
    const job = await createJob(0, 'posts');
    const instance = harness([workspaceIds[0]]);
    await instance.orchestrator.dispatchJob(job.id);
    const attempt = (await query<{ id: string }>(`
      SELECT id FROM collection_job_attempts WHERE collection_job_id = $1
    `, [job.id])).rows[0];

    getStatus.mockResolvedValueOnce('running' satisfies CollectionStatus);
    await makeReconciliationEligible(attempt.id);
    const runningMetrics = await instance.worker.runOnce();
    expect(runningMetrics.reconciliation.running).toBe(1);
    expect((await jobRepo.findById(job.id))?.status).toBe('running');

    getStatus.mockResolvedValueOnce('completed' satisfies CollectionStatus);
    await makeReconciliationEligible(attempt.id);
    const completedMetrics = await instance.worker.runOnce();
    expect(completedMetrics.reconciliation.completed).toBe(1);
    expect((await jobRepo.findById(job.id))?.status).toBe('completed');
    expect(fetchResults).toHaveBeenCalledTimes(1);
  });

  it('recovers an expired processing lease and preserves tenant scoping', async () => {
    const ownedJob = await createJob(0, 'posts');
    const otherTenantJob = await createJob(1, 'posts');
    const instance = harness([workspaceIds[0]]);
    await instance.orchestrator.dispatchJob(ownedJob.id);
    const ownedRunId = (await jobRepo.findById(ownedJob.id))!.provider_run_id!;
    const transition = await instance.lifecycle.handleWebhook(
      collector.provider,
      ownedRunId,
      'SUCCEEDED'
    );
    expect(transition.kind).toBe('process');
    const abandonedProcessing = await instance.lifecycle.claimProcessing(
      transition.attempt.id,
      'crashed-processing-worker'
    );
    expect(abandonedProcessing).not.toBeNull();
    await expireLease(transition.attempt.id);

    const metrics = await instance.worker.runOnce();

    expect(metrics.processing.claimed).toBe(1);
    expect(metrics.processing.completed).toBe(1);
    expect((await jobRepo.findById(ownedJob.id))?.status).toBe('completed');
    expect((await jobRepo.findById(otherTenantJob.id))?.status).toBe('pending');
    const otherAttempts = await query<{ count: number }>(`
      SELECT count(*)::int AS count
      FROM collection_job_attempts WHERE collection_job_id = $1
    `, [otherTenantJob.id]);
    expect(otherAttempts.rows[0].count).toBe(0);
  });
});
