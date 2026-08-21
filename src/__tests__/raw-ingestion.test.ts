import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query } from '../lib/db.js';
import { RawPayloadRepository } from '../repositories/raw-payload.repository.js';
import { RawIngestionService } from '../services/raw-ingestion.service.js';

describe('RAW Ingestion Service Integration', () => {
  let orgId: string;
  let workspaceId: string;
  let sourceId: string;
  let jobId1: string;
  let jobId2: string;
  let attemptId1: string;
  let attemptId2: string;

  const repository = new RawPayloadRepository();
  const service = new RawIngestionService(repository);

  beforeAll(async () => {
    // Setup clean test environment in DB
    const orgRes = await query(
      "INSERT INTO organizations (name, slug) VALUES ('Test Org', 'test-org-raw') RETURNING id"
    );
    orgId = orgRes.rows[0].id;

    const wsRes = await query(
      "INSERT INTO workspaces (organization_id, name, slug) VALUES ($1, 'Test Workspace', 'test-ws-raw') RETURNING id",
      [orgId]
    );
    workspaceId = wsRes.rows[0].id;

    const sourceRes = await query(
      "INSERT INTO sources (workspace_id, type, name) VALUES ($1, 'instagram', 'Test Instagram Source') RETURNING id",
      [workspaceId]
    );
    sourceId = sourceRes.rows[0].id;

    const jobRes1 = await query(
      "INSERT INTO collection_jobs (workspace_id, source_id, job_type, status) VALUES ($1, $2, 'posts', 'pending') RETURNING id",
      [workspaceId, sourceId]
    );
    jobId1 = jobRes1.rows[0].id;

    const jobRes2 = await query(
      "INSERT INTO collection_jobs (workspace_id, source_id, job_type, status) VALUES ($1, $2, 'posts', 'pending') RETURNING id",
      [workspaceId, sourceId]
    );
    jobId2 = jobRes2.rows[0].id;

    const attemptRes1 = await query(
      `INSERT INTO collection_job_attempts
        (collection_job_id, attempt_number, status, provider, completed_at)
       VALUES ($1, 1, 'failed', 'test_provider', now()) RETURNING id`,
      [jobId1]
    );
    attemptId1 = attemptRes1.rows[0].id;
    const attemptRes2 = await query(
      `INSERT INTO collection_job_attempts
        (collection_job_id, attempt_number, status, provider, completed_at)
       VALUES ($1, 1, 'failed', 'test_provider', now()) RETURNING id`,
      [jobId2]
    );
    attemptId2 = attemptRes2.rows[0].id;
  });

  afterAll(async () => {
    // Cleanup test tenant
    if (orgId) {
      await query('DELETE FROM organizations WHERE id = $1', [orgId]);
    }
  });

  it('should ingest raw payloads successfully', async () => {
    const items = [
      { id: 'post_123', shortCode: 'C_post123', caption: 'Post caption', likesCount: 100 },
      { username: 'actor_123', biography: 'Bio', followersCount: 50 },
      { text: 'Nice!', ownerUsername: 'commenter_abc', id: 'comment_123' },
    ];

    const result = await service.ingestRawItems(jobId1, attemptId1, sourceId, items);

    expect(result.totalReceived).toBe(3);
    expect(result.totalCreated).toBe(3);
    expect(result.totalSkipped).toBe(0);
    expect(result.totalFailed).toBe(0);
    expect(result.errors.length).toBe(0);

    // Verify in database
    const dbPayloads = await repository.findByJobId(jobId1);
    expect(dbPayloads.length).toBe(3);

    // Verify detected content types
    const types = dbPayloads.map(p => p.content_type);
    expect(types).toContain('post');
    expect(types).toContain('profile');
    expect(types).toContain('comment');
  });

  it('should enforce idempotency inside the same collection attempt', async () => {
    const items = [
      { id: 'post_123', shortCode: 'C_post123', caption: 'Post caption', likesCount: 100 }, // Duplicate of previous test in same job
      { id: 'post_456', shortCode: 'C_post456', caption: 'Another post', likesCount: 200 }, // New
    ];

    const result = await service.ingestRawItems(jobId1, attemptId1, sourceId, items);

    // The first item (post_123) should be skipped because of the unique constraint
    expect(result.totalReceived).toBe(2);
    expect(result.totalCreated).toBe(1);
    expect(result.totalSkipped).toBe(1);
    expect(result.totalFailed).toBe(0);
  });

  it('should allow the same item across different collection jobs', async () => {
    const items = [
      { id: 'post_123', shortCode: 'C_post123', caption: 'Post caption observed again', likesCount: 150 }, // Same external_id, different job
    ];

    const result = await service.ingestRawItems(jobId2, attemptId2, sourceId, items);

    // Should succeed because it is a different job
    expect(result.totalCreated).toBe(1);
    expect(result.totalSkipped).toBe(0);

    const dbPayloads = await repository.findByJobId(jobId2);
    expect(dbPayloads.length).toBe(1);
    expect(dbPayloads[0].payload.likesCount).toBe(150);
  });

  it('should handle database errors gracefully per-item without aborting others', async () => {
    const items = [
      { id: 'post_999', shortCode: 'C_post999', caption: 'Valid item' },
      // Force database insert error by sending a circular reference or missing database required params (not possible easily),
      // or we can test how a DB error is logged and caught.
      // To simulate a DB insert error, we can send a payload containing an type mismatch or violate constraints.
      // Wait, sourceId is a UUID. If we pass an invalid UUID format in a raw field that tries to map it, but here sourceId is passed directly.
      // What if we try to save an item with a payload that is not serializable or an invalid collection job?
    ];

    // Attempting to save with an invalid collectionJobId (UUID format mismatch) should cause a database error.
    const invalidJobInput = {
      collectionJobId: 'not-a-uuid',
      collectionJobAttemptId: 'not-a-uuid',
      sourceId,
      externalId: 'post_err',
      dedupeKey: 'external:post_err',
      contentType: 'post' as const,
      payload: { test: 'error' },
    };

    const res = await repository.save(invalidJobInput);
    expect(res.status).toBe('failed');
    expect(res.error).toBeDefined();

    // Now test batch resilience: one invalid job id and one valid job id.
    const batchInputs = [
      {
        collectionJobId: jobId1,
        collectionJobAttemptId: attemptId1,
        sourceId,
        externalId: 'post_resilient_ok',
        dedupeKey: 'external:post_resilient_ok',
        contentType: 'post' as const,
        payload: { text: 'ok' },
      },
      {
        collectionJobId: 'not-a-uuid-either',
        collectionJobAttemptId: 'not-a-uuid-either',
        sourceId,
        externalId: 'post_resilient_err',
        dedupeKey: 'external:post_resilient_err',
        contentType: 'post' as const,
        payload: { text: 'error' },
      },
    ];

    const batchRes = await repository.saveBatch(batchInputs);
    expect(batchRes.insertedCount).toBe(1);
    expect(batchRes.failedCount).toBe(1);
    expect(batchRes.errors.length).toBe(1);
    expect(batchRes.errors[0].externalId).toBe('post_resilient_err');
  });

  it('deduplicates RAW items without external_id by canonical payload digest', async () => {
    const item = { value: 42, nested: { beta: true, alpha: 'same' } };
    const first = await service.ingestRawItems(jobId1, attemptId1, sourceId, [item]);
    const replay = await service.ingestRawItems(jobId1, attemptId1, sourceId, [
      { nested: { alpha: 'same', beta: true }, value: 42 },
    ]);

    expect(first.totalCreated).toBe(1);
    expect(replay.totalCreated).toBe(0);
    expect(replay.totalSkipped).toBe(1);
  });
});
