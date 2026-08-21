import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { query } from '../lib/db.js';
import type { CollectorProvider, CollectionResult } from '../collectors/types.js';
import { DurableProcessingError } from '../domain/raw-processing.js';
import { CollectionJobRepository } from '../repositories/collection-job.repository.js';
import { CollectionJobAttemptRepository } from '../repositories/collection-job-attempt.repository.js';
import { CollectionJobEventRepository } from '../repositories/collection-job-event.repository.js';
import { RawPayloadRepository } from '../repositories/raw-payload.repository.js';
import { ActorRepository } from '../repositories/actor.repository.js';
import { ContentRepository } from '../repositories/content.repository.js';
import { InteractionRepository } from '../repositories/interaction.repository.js';
import type { MetricSnapshotRepository } from '../repositories/metric-snapshot.repository.js';
import { RawIngestionService } from '../services/raw-ingestion.service.js';
import { NormalizedIngestionService } from '../services/normalized-ingestion.service.js';
import { DurableProcessingService } from '../services/durable-processing.service.js';
import { JobLifecycleService } from '../services/job-lifecycle.service.js';
import { JobOrchestratorService } from '../services/job-orchestrator.service.js';

describe('M7-C durable processing', () => {
  vi.setConfig({ testTimeout: 50_000 });

  let organizationId: string;
  let workspaceId: string;
  let sourceId: string;
  let sequence = 0;
  const jobRepo = new CollectionJobRepository();

  beforeAll(async () => {
    const organization = await query<{ id: string }>(`
      INSERT INTO organizations (name, slug)
      VALUES ('M7-C Durable Org', $1) RETURNING id
    `, [`m7-c-durable-${Date.now()}`]);
    organizationId = organization.rows[0].id;
    const workspace = await query<{ id: string }>(`
      INSERT INTO workspaces (organization_id, name, slug)
      VALUES ($1, 'M7-C Durable Workspace', 'm7-c-durable') RETURNING id
    `, [organizationId]);
    workspaceId = workspace.rows[0].id;
    const source = await query<{ id: string }>(`
      INSERT INTO sources (workspace_id, type, name)
      VALUES ($1, 'instagram', 'M7-C Durable Source') RETURNING id
    `, [workspaceId]);
    sourceId = source.rows[0].id;
  });

  beforeEach(() => vi.clearAllMocks());

  afterAll(async () => {
    if (organizationId) await query('DELETE FROM organizations WHERE id = $1', [organizationId]);
  });

  function harness(options: {
    maxProcessingRetries?: number;
    rawIngestion?: RawIngestionService;
    normalized?: NormalizedIngestionService;
  } = {}) {
    const startRun = vi.fn();
    const getStatus = vi.fn();
    const fetchResults = vi.fn();
    const collector: CollectorProvider = {
      provider: 'm7_c_provider',
      startRun,
      getStatus,
      fetchResults,
      collect: vi.fn(),
    };
    const attemptRepo = new CollectionJobAttemptRepository();
    const lifecycle = new JobLifecycleService(
      jobRepo,
      attemptRepo,
      new CollectionJobEventRepository(),
      { maxProcessingRetries: options.maxProcessingRetries }
    );
    const rawRepo = new RawPayloadRepository();
    const rawIngestion = options.rawIngestion ?? new RawIngestionService(rawRepo);
    const normalized = options.normalized ?? new NormalizedIngestionService();
    const durable = new DurableProcessingService(lifecycle, rawRepo, normalized);
    const orchestrator = new JobOrchestratorService(
      collector,
      jobRepo,
      rawIngestion,
      normalized,
      lifecycle,
      durable
    );
    return { orchestrator, startRun, fetchResults, attemptRepo, rawRepo };
  }

  async function dispatched(
    instance: ReturnType<typeof harness>,
    jobType: 'profile' | 'posts' | 'comments' | 'full',
    result: CollectionResult,
    maxRetries = 3
  ) {
    sequence += 1;
    const job = await jobRepo.create({
      workspace_id: workspaceId,
      source_id: sourceId,
      job_type: jobType,
      target_identifier: `m7c_${Date.now()}_${sequence}`,
      max_retries: maxRetries,
    });
    instance.startRun.mockResolvedValueOnce({
      provider: 'm7_c_provider',
      providerRunId: result.providerRunId,
    });
    await instance.orchestrator.dispatchJob(job.id);
    instance.fetchResults.mockResolvedValue(result);
    return job;
  }

  it('replays RAW persistence after a crash without duplicating rows', async () => {
    const rawIngestion = new RawIngestionService();
    const actualIngest = rawIngestion.ingestRawItems.bind(rawIngestion);
    vi.spyOn(rawIngestion, 'ingestRawItems').mockImplementationOnce(async (...args) => {
      await actualIngest(...args);
      throw new DurableProcessingError(
        'Simulated crash after RAW commit',
        'raw_commit_crash',
        'raw_persistence',
        true
      );
    });
    const instance = harness({ rawIngestion });
    const runId = `m7c_raw_crash_${Date.now()}`;
    const job = await dispatched(instance, 'posts', {
      provider: 'm7_c_provider',
      providerRunId: runId,
      status: 'completed',
      itemCount: 1,
      items: [{ id: 'raw-crash-post', shortCode: 'RawCrash', ownerId: 'raw-owner' }],
    });

    const first = await instance.orchestrator.processWebhook(runId, 'SUCCEEDED');
    expect(first).toEqual(expect.objectContaining({ status: 'processing', processed: true }));
    const attempt = (await query(`
      SELECT * FROM collection_job_attempts WHERE collection_job_id = $1
    `, [job.id])).rows[0];
    expect(attempt.processing_retry_count).toBe(1);
    expect((await instance.rawRepo.findByAttemptId(attempt.id))).toHaveLength(1);

    await query(`
      UPDATE collection_job_attempts SET next_action_at = now() - interval '1 second'
      WHERE id = $1
    `, [attempt.id]);
    const replay = await instance.orchestrator.resumeProcessing(attempt.id);
    expect(replay.status).toBe('completed');
    const raws = await instance.rawRepo.findByAttemptId(attempt.id);
    expect(raws).toHaveLength(1);
    expect(raws[0]).toEqual(expect.objectContaining({ is_processed: true, processing_attempts: 1 }));
    expect(instance.fetchResults).toHaveBeenCalledTimes(2);
  });

  it('retries normalization on the same attempt and safely replays persisted RAW', async () => {
    const realNormalized = new NormalizedIngestionService();
    const normalized = new NormalizedIngestionService();
    vi.spyOn(normalized, 'ingestRawPayload')
      .mockRejectedValueOnce(new DurableProcessingError(
        'Transient normalized persistence outage',
        'normalized_outage',
        'normalization_persistence',
        true
      ))
      .mockImplementation((...args) => realNormalized.ingestRawPayload(...args));
    const instance = harness({ normalized });
    const runId = `m7c_processing_replay_${Date.now()}`;
    const job = await dispatched(instance, 'posts', {
      provider: 'm7_c_provider',
      providerRunId: runId,
      status: 'completed',
      itemCount: 1,
      items: [{ id: 'processing-replay-post', shortCode: 'Replay', ownerId: 'replay-owner' }],
    });

    expect((await instance.orchestrator.processWebhook(runId, 'SUCCEEDED')).status).toBe('processing');
    const attempt = (await query(`
      SELECT * FROM collection_job_attempts WHERE collection_job_id = $1
    `, [job.id])).rows[0];
    await query(`
      UPDATE collection_job_attempts SET next_action_at = now() - interval '1 second'
      WHERE id = $1
    `, [attempt.id]);

    const replay = await instance.orchestrator.resumeProcessing(attempt.id);
    expect(replay.status).toBe('completed');
    const raws = await instance.rawRepo.findByAttemptId(attempt.id);
    expect(raws).toHaveLength(1);
    expect(raws[0]).toEqual(expect.objectContaining({
      is_processed: true,
      processing_error: null,
      processing_attempts: 2,
    }));
    expect(instance.fetchResults).toHaveBeenCalledTimes(1);
  });

  it('terminates partial when one deterministic item fails instead of swallowing it', async () => {
    const instance = harness();
    const runId = `m7c_partial_${Date.now()}`;
    const job = await dispatched(instance, 'posts', {
      provider: 'm7_c_provider',
      providerRunId: runId,
      status: 'completed',
      itemCount: 2,
      items: [
        { id: 'partial-valid', shortCode: 'PartialValid', ownerId: 'partial-owner' },
        { id: 'partial-invalid', shortCode: 'PartialInvalid' },
      ],
    });

    const result = await instance.orchestrator.processWebhook(runId, 'SUCCEEDED');
    expect(result.status).toBe('partial');
    const finalJob = await jobRepo.findById(job.id);
    expect(finalJob?.result_summary).toEqual(expect.objectContaining({
      schemaVersion: 2,
      rawProcessed: 1,
      rawProcessingFailed: 1,
      contentsProcessed: 1,
    }));
    const raws = await query(`
      SELECT is_processed, processing_error, processing_attempts
      FROM raw_payloads WHERE collection_job_id = $1 ORDER BY external_id
    `, [job.id]);
    expect(raws.rows.filter((raw) => raw.is_processed)).toHaveLength(1);
    expect(raws.rows.filter((raw) => !raw.is_processed)[0].processing_error).toContain('post_owner_missing');
  });

  it('turns an exhausted metric snapshot retry into partial, not completed', async () => {
    let calls = 0;
    const metricRepo = {
      recordChange: vi.fn(async () => {
        calls += 1;
        return calls <= 3
          ? { id: null, status: 'ignored' as const }
          : { id: null, status: 'failed' as const, error: 'snapshot unavailable' };
      }),
    } as unknown as MetricSnapshotRepository;
    const normalized = new NormalizedIngestionService(
      new ActorRepository(),
      new ContentRepository(),
      new InteractionRepository(),
      metricRepo
    );
    const instance = harness({ normalized, maxProcessingRetries: 0 });
    const runId = `m7c_snapshot_partial_${Date.now()}`;
    const job = await dispatched(instance, 'posts', {
      provider: 'm7_c_provider',
      providerRunId: runId,
      status: 'completed',
      itemCount: 2,
      items: [
        { id: 'snapshot-valid', shortCode: 'SnapshotValid', ownerId: 'snapshot-owner' },
        { id: 'snapshot-failed', shortCode: 'SnapshotFailed', ownerId: 'snapshot-owner' },
      ],
    });

    const result = await instance.orchestrator.processWebhook(runId, 'SUCCEEDED');
    expect(result.status).toBe('partial');
    expect((await jobRepo.findById(job.id))?.result_summary).toEqual(expect.objectContaining({
      rawProcessed: 1,
      rawProcessingFailed: 1,
    }));
  });

  it('retries an empty profile as a new attempt but completes empty posts', async () => {
    const profileInstance = harness();
    const profileRun = `m7c_empty_profile_${Date.now()}`;
    const profileJob = await dispatched(profileInstance, 'profile', {
      provider: 'm7_c_provider',
      providerRunId: profileRun,
      status: 'completed',
      itemCount: 0,
      items: [],
    });
    const profile = await profileInstance.orchestrator.processWebhook(profileRun, 'SUCCEEDED');
    expect(profile.status).toBe('pending');
    expect(await jobRepo.findById(profileJob.id)).toEqual(expect.objectContaining({
      retry_count: 1,
      terminal_reason_code: null,
    }));

    const postsInstance = harness();
    const postsRun = `m7c_empty_posts_${Date.now()}`;
    await dispatched(postsInstance, 'posts', {
      provider: 'm7_c_provider',
      providerRunId: postsRun,
      status: 'completed',
      itemCount: 0,
      items: [],
    });
    const posts = await postsInstance.orchestrator.processWebhook(postsRun, 'SUCCEEDED');
    expect(posts.status).toBe('completed');
  });
});
