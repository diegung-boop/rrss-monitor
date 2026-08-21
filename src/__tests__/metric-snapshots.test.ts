import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query } from '../lib/db.js';
import { MetricSnapshotRepository } from '../repositories/metric-snapshot.repository.js';

describe('Metric Snapshots Ingestion (Change-only Strategy)', () => {
  let orgId: string;
  let workspaceId: string;
  let sourceId: string;
  let jobId1: string;
  let jobId2: string;
  let entityId: string; // Representing a post UUID

  const repository = new MetricSnapshotRepository();

  beforeAll(async () => {
    // Setup clean test tenant
    const orgRes = await query(
      "INSERT INTO organizations (name, slug) VALUES ('Test Org Metrics', 'test-org-metrics') RETURNING id"
    );
    orgId = orgRes.rows[0].id;

    const wsRes = await query(
      "INSERT INTO workspaces (organization_id, name, slug) VALUES ($1, 'Test Workspace Metrics', 'test-ws-metrics') RETURNING id",
      [orgId]
    );
    workspaceId = wsRes.rows[0].id;

    const sourceRes = await query(
      "INSERT INTO sources (workspace_id, type, name) VALUES ($1, 'instagram', 'Instagram Metrics Source') RETURNING id",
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

    // Create a mock content item to attach snapshots to
    // First need an actor
    const actorRes = await query(
      "INSERT INTO actors (source_id, external_id, platform_username) VALUES ($1, 'user_metrics_1', 'user_metrics') RETURNING id",
      [sourceId]
    );
    const actorId = actorRes.rows[0].id;

    const contentRes = await query(
      `INSERT INTO contents (source_id, actor_id, external_id, current_likes)
       VALUES ($1, $2, 'post_metrics_1', 100) RETURNING id`,
      [sourceId, actorId]
    );
    entityId = contentRes.rows[0].id;
  });

  afterAll(async () => {
    // Cleanup
    if (orgId) {
      await query('DELETE FROM organizations WHERE id = $1', [orgId]);
    }
  });

  it('should create an initial snapshot on first observation with previous_value = null', async () => {
    const res = await repository.recordChange({
      sourceId,
      entityType: 'content',
      entityId,
      metricName: 'likes',
      value: 1000,
      collectionJobId: jobId1,
    });

    expect(res.status).toBe('inserted');
    expect(res.id).not.toBeNull();

    // Verify in database
    const snapshots = await repository.findByEntity('content', entityId);
    expect(snapshots.length).toBe(1);
    expect(snapshots[0].value).toBe(1000);
    expect(snapshots[0].previous_value).toBeNull();
    expect(snapshots[0].collection_job_id).toBe(jobId1);
  });

  it('should ignore duplicate metric values and prevent redundant snapshots', async () => {
    // Attempting to record 1000 likes again (same value)
    const res = await repository.recordChange({
      sourceId,
      entityType: 'content',
      entityId,
      metricName: 'likes',
      value: 1000,
      collectionJobId: jobId2,
    });

    expect(res.status).toBe('ignored');
    expect(res.id).toBeNull();

    // Verify that NO new row was added to the database
    const snapshots = await repository.findByEntity('content', entityId);
    expect(snapshots.length).toBe(1); // Still only the initial snapshot
  });

  it('should create a new snapshot when the metric value changes, referencing previous_value', async () => {
    // Value changes to 1200
    const res = await repository.recordChange({
      sourceId,
      entityType: 'content',
      entityId,
      metricName: 'likes',
      value: 1200,
      collectionJobId: jobId2,
    });

    expect(res.status).toBe('inserted');
    expect(res.id).not.toBeNull();

    // Verify in database
    const snapshots = await repository.findByEntity('content', entityId);
    expect(snapshots.length).toBe(2);
    expect(snapshots[1].value).toBe(1200);
    expect(snapshots[1].previous_value).toBe(1000); // Correctly resolved the previous snapshot value
    expect(snapshots[1].collection_job_id).toBe(jobId2);
  });

  it('should not record a snapshot when the value is null or undefined', async () => {
    const res = await repository.recordChange({
      sourceId,
      entityType: 'content',
      entityId,
      metricName: 'likes',
      value: null, // Scraper didn't return likes this time
      collectionJobId: jobId2,
    });

    expect(res.status).toBe('ignored');
    expect(res.id).toBeNull();

    // Verify no new snapshot is added (still 2)
    const snapshots = await repository.findByEntity('content', entityId);
    expect(snapshots.length).toBe(2);
  });

  it('should handle concurrent updates safely and record exactly one snapshot when the same changed value is sent simultaneously', async () => {
    // Current value in DB is 1200.
    // Dispatched 5 concurrent requests updating to 1500.
    const promises = Array.from({ length: 5 }).map(() =>
      repository.recordChange({
        sourceId,
        entityType: 'content',
        entityId,
        metricName: 'likes',
        value: 1500,
        collectionJobId: jobId2,
      })
    );

    const results = await Promise.all(promises);

    // Exactly one should be 'inserted', and the rest should be 'ignored'
    const insertedCount = results.filter(r => r.status === 'inserted').length;
    const ignoredCount = results.filter(r => r.status === 'ignored').length;

    expect(insertedCount).toBe(1);
    expect(ignoredCount).toBe(4);

    // Verify in database: total should now be 3 snapshots (1000 -> 1200 -> 1500)
    const snapshots = await repository.findByEntity('content', entityId);
    expect(snapshots.length).toBe(3);
    expect(snapshots[2].value).toBe(1500);
    expect(snapshots[2].previous_value).toBe(1200);
  });
});
