import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { query } from '../lib/db';
import type { CollectorProvider } from '../collectors/types';
import { ProviderError, StaleLeaseError } from '../domain/provider-errors';
import { retryDelayMs } from '../domain/job-retry';
import { CollectionJobRepository } from '../repositories/collection-job.repository';
import { CollectionJobAttemptRepository } from '../repositories/collection-job-attempt.repository';
import { CollectionJobEventRepository } from '../repositories/collection-job-event.repository';
import { JobLifecycleService } from '../services/job-lifecycle.service';
import { JobOrchestratorService } from '../services/job-orchestrator.service';

describe('M7-B job lifecycle', () => {
  vi.setConfig({ testTimeout: 40_000 });

  let organizationId: string;
  let workspaceId: string;
  let sourceId: string;
  let targetSequence = 0;

  const jobRepo = new CollectionJobRepository();
  const attemptRepo = new CollectionJobAttemptRepository();
  const eventRepo = new CollectionJobEventRepository();
  const mockStartRun = vi.fn();
  const mockGetStatus = vi.fn();
  const mockFetchResults = vi.fn();
  const mockCollect = vi.fn();
  const collector: CollectorProvider = {
    provider: 'm7b_provider',
    startRun: mockStartRun,
    getStatus: mockGetStatus,
    fetchResults: mockFetchResults,
    collect: mockCollect,
  };
  const orchestrator = new JobOrchestratorService(collector, jobRepo);

  const nextTarget = () => `m7b_target_${Date.now()}_${++targetSequence}`;
  const nextRun = () => `m7b_run_${Date.now()}_${targetSequence}`;

  async function createJob(maxRetries = 3) {
    return jobRepo.create({
      workspace_id: workspaceId,
      source_id: sourceId,
      job_type: 'posts',
      target_identifier: nextTarget(),
      max_retries: maxRetries,
    });
  }

  async function dispatch(jobId: string, runId = nextRun()) {
    mockStartRun.mockResolvedValueOnce({ provider: collector.provider, providerRunId: runId });
    const job = await orchestrator.dispatchJob(jobId);
    return { job, runId };
  }

  beforeAll(async () => {
    const organization = await query<{ id: string }>(`
      INSERT INTO organizations (name, slug)
      VALUES ('M7-B Lifecycle Org', $1)
      RETURNING id
    `, [`m7-b-lifecycle-${Date.now()}`]);
    organizationId = organization.rows[0].id;
    const workspace = await query<{ id: string }>(`
      INSERT INTO workspaces (organization_id, name, slug)
      VALUES ($1, 'M7-B Lifecycle Workspace', 'm7-b-lifecycle')
      RETURNING id
    `, [organizationId]);
    workspaceId = workspace.rows[0].id;
    const source = await query<{ id: string }>(`
      INSERT INTO sources (workspace_id, type, name)
      VALUES ($1, 'm7_b_test', 'M7-B Test Source')
      RETURNING id
    `, [workspaceId]);
    sourceId = source.rows[0].id;
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterAll(async () => {
    if (organizationId) await query('DELETE FROM organizations WHERE id = $1', [organizationId]);
  });

  it('claims atomically and dispatches exactly one attempt under concurrent callers', async () => {
    const job = await createJob();
    const runId = nextRun();
    mockStartRun.mockResolvedValue({ provider: collector.provider, providerRunId: runId });

    await Promise.all([
      orchestrator.dispatchJob(job.id),
      orchestrator.dispatchJob(job.id),
      orchestrator.dispatchJob(job.id),
    ]);

    expect(mockStartRun).toHaveBeenCalledTimes(1);
    const attempts = await query(`
      SELECT * FROM collection_job_attempts WHERE collection_job_id = $1
    `, [job.id]);
    expect(attempts.rows).toHaveLength(1);
    expect(attempts.rows[0]).toEqual(expect.objectContaining({
      attempt_number: 1,
      status: 'dispatched',
      provider: collector.provider,
      provider_run_id: runId,
      lease_token: null,
    }));
    const events = await eventRepo.findByJobId(job.id);
    expect(events.map((event) => event.event_type)).toEqual([
      'attempt.dispatch_claimed',
      'attempt.dispatch_call_started',
      'attempt.dispatched',
    ]);
  });

  it('uses deterministic exponential backoff and consumes only additional retries', async () => {
    expect(retryDelayMs('job-a', 2)).toBe(retryDelayMs('job-a', 2));
    expect(retryDelayMs('job-a', 2)).toBeGreaterThanOrEqual(48_000);
    expect(retryDelayMs('job-a', 2)).toBeLessThanOrEqual(72_000);

    const job = await createJob(1);
    const error = new ProviderError('Provider rejected before creating a run', {
      code: 'provider_unavailable',
      retryable: true,
      stage: 'dispatch',
      dispatchOutcome: 'not_created',
    });
    mockStartRun.mockRejectedValueOnce(error);
    const pending = await orchestrator.dispatchJob(job.id);
    expect(pending).toEqual(expect.objectContaining({ status: 'pending', retry_count: 1 }));
    expect(pending.next_attempt_at).toBeInstanceOf(Date);

    await query('UPDATE collection_jobs SET next_attempt_at = now() - interval \'1 second\' WHERE id = $1', [job.id]);
    const secondRun = nextRun();
    await dispatch(job.id, secondRun);
    const terminal = await orchestrator.processWebhook(secondRun, 'TIMED-OUT');
    expect(terminal).toEqual(expect.objectContaining({ status: 'failed', processed: true }));

    const finalJob = await jobRepo.findById(job.id);
    expect(finalJob).toEqual(expect.objectContaining({
      status: 'failed',
      retry_count: 1,
      terminal_reason_code: 'retry_budget_exhausted',
    }));
    const attempts = await query(`
      SELECT attempt_number, status FROM collection_job_attempts
      WHERE collection_job_id = $1 ORDER BY attempt_number
    `, [job.id]);
    expect(attempts.rows).toEqual([
      { attempt_number: 1, status: 'failed' },
      { attempt_number: 2, status: 'failed' },
    ]);
  });

  it('processes concurrent failure webhooks once without consuming duplicate retries', async () => {
    const job = await createJob(3);
    const { runId } = await dispatch(job.id);

    const results = await Promise.all([
      orchestrator.processWebhook(runId, 'TIMED-OUT'),
      orchestrator.processWebhook(runId, 'TIMED-OUT'),
      orchestrator.processWebhook(runId, 'TIMED-OUT'),
    ]);
    expect(results.filter((result) => result.processed)).toHaveLength(1);
    expect(results.filter((result) => !result.processed)).toHaveLength(2);

    const currentJob = await jobRepo.findById(job.id);
    expect(currentJob).toEqual(expect.objectContaining({ status: 'pending', retry_count: 1 }));
    const attempts = await query(`
      SELECT count(*)::int AS count FROM collection_job_attempts WHERE collection_job_id = $1
    `, [job.id]);
    expect(attempts.rows[0].count).toBe(1);
  });

  it('ignores a late success from a failed prior attempt after a retry was dispatched', async () => {
    const job = await createJob(3);
    const first = await dispatch(job.id, nextRun());
    await orchestrator.processWebhook(first.runId, 'TIMED-OUT');
    await query('UPDATE collection_jobs SET next_attempt_at = now() - interval \'1 second\' WHERE id = $1', [job.id]);
    const second = await dispatch(job.id, nextRun());

    const late = await orchestrator.processWebhook(first.runId, 'SUCCEEDED');
    expect(late).toEqual(expect.objectContaining({ processed: false, reason: 'late' }));
    const currentJob = await jobRepo.findById(job.id);
    expect(currentJob).toEqual(expect.objectContaining({
      status: 'dispatched',
      provider_run_id: second.runId,
    }));
    expect(mockFetchResults).not.toHaveBeenCalled();
  });

  it('records a conflicting failure while success processing is already in flight', async () => {
    const job = await createJob();
    const { runId } = await dispatch(job.id);
    let releaseResults!: () => void;
    const resultsGate = new Promise<void>((resolve) => { releaseResults = resolve; });
    mockFetchResults.mockImplementationOnce(async () => {
      await resultsGate;
      return {
        provider: collector.provider,
        providerRunId: runId,
        status: 'completed',
        itemCount: 0,
        items: [],
      };
    });

    const successPromise = orchestrator.processWebhook(runId, 'SUCCEEDED');
    await vi.waitFor(
      () => expect(mockFetchResults).toHaveBeenCalledTimes(1),
      { timeout: 10_000, interval: 100 }
    );
    const conflict = await orchestrator.processWebhook(runId, 'FAILED');
    expect(conflict).toEqual(expect.objectContaining({ processed: false, reason: 'conflict' }));
    releaseResults();
    const success = await successPromise;
    expect(success).toEqual(expect.objectContaining({ status: 'completed', processed: true }));
  });

  it('rejects a stale fencing token without overwriting the attempt or job', async () => {
    const fixedNow = new Date('2026-08-20T12:00:00.000Z');
    const lifecycle = new JobLifecycleService(jobRepo, attemptRepo, eventRepo, {
      dispatchLeaseMs: 60_000,
      now: () => fixedNow,
    });
    const job = await createJob();
    const claim = await lifecycle.claimDispatch(job.id, collector.provider, 'm7b-test-worker');
    expect(claim).not.toBeNull();
    await query(`
      UPDATE collection_job_attempts
      SET lease_expires_at = $2
      WHERE id = $1
    `, [claim!.attempt.id, new Date(fixedNow.getTime() - 1)]);

    await expect(lifecycle.markDispatched(claim!, nextRun())).rejects.toBeInstanceOf(StaleLeaseError);
    const attempt = await attemptRepo.findById(claim!.attempt.id);
    const currentJob = await jobRepo.findById(job.id);
    expect(attempt).toEqual(expect.objectContaining({ status: 'dispatching', provider_run_id: null }));
    expect(currentJob).toEqual(expect.objectContaining({ status: 'dispatching', provider_run_id: null }));
  });
});
