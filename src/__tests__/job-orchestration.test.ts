import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { query } from '../lib/db.js';
import { CollectionJobRepository } from '../repositories/collection-job.repository.js';
import { JobOrchestratorService } from '../services/job-orchestrator.service.js';
import { CollectorProvider } from '../collectors/types.js';

describe('Job Orchestration and Webhook Handling Integration', () => {
  vi.setConfig({ testTimeout: 15000 });

  let orgId: string;
  let workspaceId: string;
  let sourceId: string;

  const jobRepo = new CollectionJobRepository();

  // Create collector mock
  const mockStartRun = vi.fn();
  const mockGetStatus = vi.fn();
  const mockFetchResults = vi.fn();
  const mockCollect = vi.fn();

  const mockCollector: CollectorProvider = {
    provider: 'mock_provider',
    startRun: mockStartRun,
    getStatus: mockGetStatus,
    fetchResults: mockFetchResults,
    collect: mockCollect,
  };

  const orchestrator = new JobOrchestratorService(mockCollector, jobRepo);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  beforeAll(async () => {
    // Setup clean test tenant
    const orgRes = await query(
      "INSERT INTO organizations (name, slug) VALUES ('Test Org Jobs', 'test-org-jobs') RETURNING id"
    );
    orgId = orgRes.rows[0].id;

    const wsRes = await query(
      "INSERT INTO workspaces (organization_id, name, slug) VALUES ($1, 'Test Workspace Jobs', 'test-ws-jobs') RETURNING id",
      [orgId]
    );
    workspaceId = wsRes.rows[0].id;

    const sourceRes = await query(
      "INSERT INTO sources (workspace_id, type, name) VALUES ($1, 'instagram', 'Instagram Job Source') RETURNING id",
      [workspaceId]
    );
    sourceId = sourceRes.rows[0].id;
  });

  afterAll(async () => {
    // Cleanup
    if (orgId) {
      await query('DELETE FROM organizations WHERE id = $1', [orgId]);
    }
  });

  it('should dispatch job, process webhook succeeded, ingest raw data, and normalize data in end-to-end success flow', async () => {
    // 1. Create pending job
    const job = await jobRepo.create({
      workspace_id: workspaceId,
      source_id: sourceId,
      job_type: 'posts',
      target_identifier: 'test_orchestrate',
    });
    expect(job.status).toBe('pending');

    // 2. Dispatch
    const runId = `run_${Date.now()}`;
    mockStartRun.mockResolvedValueOnce({ provider: 'mock_provider', providerRunId: runId });

    const dispatched = await orchestrator.dispatchJob(job.id);
    expect(dispatched.status).toBe('dispatched');
    expect(dispatched.provider_run_id).toBe(runId);

    // 3. Process webhook SUCCEEDED
    mockFetchResults.mockResolvedValueOnce({
      provider: 'mock_provider',
      providerRunId: runId,
      status: 'completed',
      itemCount: 2,
      items: [
        { id: 'post_orch_1', shortCode: 'Orch1', caption: 'Ingested post 1', likesCount: 50, ownerId: 'user_orch', ownerUsername: 'orch_user' },
        { id: 'post_orch_2', shortCode: 'Orch2', caption: 'Ingested post 2', likesCount: 99, ownerId: 'user_orch', ownerUsername: 'orch_user' },
      ],
    });

    const webhookResult = await orchestrator.processWebhook(runId, 'SUCCEEDED');
    expect(webhookResult.status).toBe('completed');
    expect(webhookResult.processed).toBe(true);

    // Verify job in database is marked completed
    const finalJob = await jobRepo.findById(job.id);
    expect(finalJob!.status).toBe('completed');
    expect(finalJob!.result_summary).toEqual(
      expect.objectContaining({
        rawReceived: 2,
        rawCreated: 2,
        actorsProcessed: 0, // No profile raw payload processed directly
        contentsProcessed: 2,
      })
    );

    // Verify raw payloads exist
    const { rows: raws } = await query('SELECT * FROM raw_payloads WHERE collection_job_id = $1', [job.id]);
    expect(raws.length).toBe(2);

    // Verify normalized content exists
    const { rows: contents } = await query('SELECT * FROM contents WHERE source_id = $1 AND external_id IN ($2, $3)', [
      sourceId,
      'post_orch_1',
      'post_orch_2',
    ]);
    expect(contents.length).toBe(2);
  });

  it('should ignore duplicate webhook processing requests (idempotency)', async () => {
    // 1. Create a job already dispatched
    const runId = `run_idemp_${Date.now()}`;
    const job = await jobRepo.create({
      workspace_id: workspaceId,
      source_id: sourceId,
      job_type: 'posts',
      target_identifier: 'test_idemp',
    });
    await jobRepo.update(job.id, {
      status: 'dispatched',
      provider: 'mock_provider',
      provider_run_id: runId,
    });

    // Mock results for first run
    mockFetchResults.mockResolvedValueOnce({
      provider: 'mock_provider',
      providerRunId: runId,
      status: 'completed',
      itemCount: 1,
      items: [{ id: 'post_idemp_1', shortCode: 'Idemp1', caption: 'caption', ownerId: 'user_idemp', ownerUsername: 'idemp_user' }],
    });

    // Send first webhook
    const res1 = await orchestrator.processWebhook(runId, 'SUCCEEDED');
    expect(res1.status).toBe('completed');
    expect(res1.processed).toBe(true);

    // Send duplicate webhook
    const res2 = await orchestrator.processWebhook(runId, 'SUCCEEDED');
    // Status remains completed, but processed is false, and it does NOT call mockFetchResults again
    expect(res2.status).toBe('completed');
    expect(res2.processed).toBe(false);
    expect(mockFetchResults).toHaveBeenCalledTimes(1); // Only called once in total
  });

  it('should handle simultaneous concurrent webhooks correctly by processing exactly once', async () => {
    const runId = `run_concurrent_${Date.now()}`;
    const job = await jobRepo.create({
      workspace_id: workspaceId,
      source_id: sourceId,
      job_type: 'posts',
      target_identifier: 'test_concurrent',
    });
    await jobRepo.update(job.id, {
      status: 'dispatched',
      provider: 'mock_provider',
      provider_run_id: runId,
    });

    // Mock results
    mockFetchResults.mockResolvedValueOnce({
      provider: 'mock_provider',
      providerRunId: runId,
      status: 'completed',
      itemCount: 1,
      items: [{ id: 'post_concurrent_1', shortCode: 'Concur1', caption: 'caption', ownerId: 'user_concurrent', ownerUsername: 'concurrent_user' }],
    });

    // Dispatch 3 webhooks simultaneously
    const promises = Array.from({ length: 3 }).map(() =>
      orchestrator.processWebhook(runId, 'SUCCEEDED')
    );

    const results = await Promise.all(promises);

    const processedCount = results.filter(r => r.processed === true).length;
    const ignoredCount = results.filter(r => r.processed === false).length;

    // Exactly one should process, the other two lock on FOR UPDATE, see status 'processing' or 'completed' and abort
    expect(processedCount).toBe(1);
    expect(ignoredCount).toBe(2);
  });

  it('should increment retry count and transition back to pending on retryable errors (e.g., timeout)', async () => {
    const job = await jobRepo.create({
      workspace_id: workspaceId,
      source_id: sourceId,
      job_type: 'posts',
      target_identifier: 'test_retry',
      max_retries: 3,
    });

    // Try to dispatch, but startRun throws a retryable error (e.g. rate limit 429)
    mockStartRun.mockRejectedValueOnce(new Error('Rate limit exceeded (429)'));

    const result = await orchestrator.dispatchJob(job.id);
    expect(result.status).toBe('pending');
    expect(result.retry_count).toBe(1);
    expect(result.error_message).toContain('Attempt 0 failed: Rate limit exceeded (429)');
  });

  it('should fail immediately without retrying on fatal errors (e.g., Profile 404)', async () => {
    const job = await jobRepo.create({
      workspace_id: workspaceId,
      source_id: sourceId,
      job_type: 'posts',
      target_identifier: 'test_fatal',
      max_retries: 3,
    });

    // Try to dispatch, but startRun throws a fatal error (e.g. profile not found)
    mockStartRun.mockRejectedValueOnce(new Error('Instagram Profile not found (404)'));

    const result = await orchestrator.dispatchJob(job.id);
    expect(result.status).toBe('failed');
    expect(result.retry_count).toBe(0); // No retries attempted
    expect(result.error_message).toBe('Instagram Profile not found (404)');
  });
});
