import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { query } from '../lib/db';
import { maximumAttempts } from '../domain/job-lifecycle';

describe('M7-A job lifecycle foundation', () => {
  let organizationId: string;
  let workspaceId: string;
  let sourceId: string;
  let targetSequence = 0;

  const nextTarget = () => `m7a_target_${++targetSequence}`;

  async function createJob(status = 'pending', target = nextTarget()) {
    const result = await query<{ id: string }>(`
      INSERT INTO collection_jobs (
        workspace_id, source_id, job_type, status, target_identifier
      ) VALUES ($1, $2, 'posts', $3, $4)
      RETURNING id
    `, [workspaceId, sourceId, status, target]);
    return result.rows[0].id;
  }

  beforeAll(async () => {
    const organization = await query<{ id: string }>(`
      INSERT INTO organizations (name, slug)
      VALUES ('M7-A Foundation Org', $1)
      RETURNING id
    `, [`m7-a-foundation-${Date.now()}`]);
    organizationId = organization.rows[0].id;

    const workspace = await query<{ id: string }>(`
      INSERT INTO workspaces (organization_id, name, slug)
      VALUES ($1, 'M7-A Foundation Workspace', 'm7-a-foundation')
      RETURNING id
    `, [organizationId]);
    workspaceId = workspace.rows[0].id;

    const source = await query<{ id: string }>(`
      INSERT INTO sources (workspace_id, type, name)
      VALUES ($1, 'm7_a_test', 'M7-A Test Source')
      RETURNING id
    `, [workspaceId]);
    sourceId = source.rows[0].id;
  });

  afterAll(async () => {
    if (organizationId) {
      await query('DELETE FROM organizations WHERE id = $1', [organizationId]);
    }
  });

  it('defines max_retries as retries in addition to the initial attempt', () => {
    expect(maximumAttempts(0)).toBe(1);
    expect(maximumAttempts(3)).toBe(4);
    expect(() => maximumAttempts(-1)).toThrow(RangeError);
    expect(() => maximumAttempts(1.5)).toThrow(RangeError);
  });

  it('accepts dispatching and rejects invalid retry counters', async () => {
    const dispatchingJob = await createJob('dispatching');
    expect(dispatchingJob).toBeTruthy();

    await expect(query(`
      INSERT INTO collection_jobs (
        workspace_id, source_id, job_type, status, target_identifier, retry_count, max_retries
      ) VALUES ($1, $2, 'posts', 'pending', $3, -1, 3)
    `, [workspaceId, sourceId, nextTarget()])).rejects.toMatchObject({ code: '23514' });

    await expect(query(`
      INSERT INTO collection_jobs (
        workspace_id, source_id, job_type, status, target_identifier, retry_count, max_retries
      ) VALUES ($1, $2, 'posts', 'pending', $3, 4, 3)
    `, [workspaceId, sourceId, nextTarget()])).rejects.toMatchObject({ code: '23514' });
  });

  it('enforces one active logical job for the same tenant/source/target', async () => {
    const target = nextTarget();
    await createJob('pending', target);

    await expect(createJob('processing', target)).rejects.toMatchObject({ code: '23505' });
    await createJob('completed', target);
  });

  it('keeps provider nullable only for legacy-compatible attempts', async () => {
    const jobId = await createJob('failed');
    const result = await query<{ provider: string | null }>(`
      INSERT INTO collection_job_attempts (
        collection_job_id, attempt_number, status, completed_at,
        metadata
      ) VALUES ($1, 1, 'failed', now(), '{"legacyBackfill": true}')
      RETURNING provider
    `, [jobId]);
    expect(result.rows[0].provider).toBeNull();

    const invalidJobId = await createJob('failed');
    await expect(query(`
      INSERT INTO collection_job_attempts (
        collection_job_id, attempt_number, status, provider_run_id, completed_at
      ) VALUES ($1, 1, 'failed', 'run_without_provider', now())
    `, [invalidJobId])).rejects.toMatchObject({ code: '23514' });
  });

  it('allows provider_run_id assignment once and rejects replacement or removal', async () => {
    const jobId = await createJob('dispatching');
    const inserted = await query<{ id: string }>(`
      INSERT INTO collection_job_attempts (
        collection_job_id, attempt_number, status, provider
      ) VALUES ($1, 1, 'dispatching', 'apify')
      RETURNING id
    `, [jobId]);
    const attemptId = inserted.rows[0].id;

    await query(`UPDATE collection_job_attempts SET provider_run_id = 'run_once' WHERE id = $1`, [attemptId]);
    await expect(query(`
      UPDATE collection_job_attempts SET provider_run_id = 'run_replaced' WHERE id = $1
    `, [attemptId])).rejects.toMatchObject({ code: '23514' });
    await expect(query(`
      UPDATE collection_job_attempts SET provider_run_id = NULL WHERE id = $1
    `, [attemptId])).rejects.toMatchObject({ code: '23514' });
  });

  it('requires terminal timestamps and unique provider runs', async () => {
    const firstJobId = await createJob('failed');
    await expect(query(`
      INSERT INTO collection_job_attempts (
        collection_job_id, attempt_number, status, provider
      ) VALUES ($1, 1, 'failed', 'apify')
    `, [firstJobId])).rejects.toMatchObject({ code: '23514' });

    await query(`
      INSERT INTO collection_job_attempts (
        collection_job_id, attempt_number, status, provider, provider_run_id, completed_at
      ) VALUES ($1, 1, 'failed', 'apify', 'm7a_unique_run', now())
    `, [firstJobId]);

    const secondJobId = await createJob('failed');
    await expect(query(`
      INSERT INTO collection_job_attempts (
        collection_job_id, attempt_number, status, provider, provider_run_id, completed_at
      ) VALUES ($1, 1, 'failed', 'apify', 'm7a_unique_run', now())
    `, [secondJobId])).rejects.toMatchObject({ code: '23505' });
  });

  it('allows only one active attempt per job', async () => {
    const jobId = await createJob('dispatching');
    await query(`
      INSERT INTO collection_job_attempts (
        collection_job_id, attempt_number, status, provider
      ) VALUES ($1, 1, 'dispatching', 'apify')
    `, [jobId]);

    await expect(query(`
      INSERT INTO collection_job_attempts (
        collection_job_id, attempt_number, status, provider
      ) VALUES ($1, 2, 'processing', 'apify')
    `, [jobId])).rejects.toMatchObject({ code: '23505' });
  });

  it('deduplicates event keys and prevents an attempt from being attached to another job', async () => {
    const firstJobId = await createJob('failed');
    const secondJobId = await createJob('failed');
    const attempt = await query<{ id: string }>(`
      INSERT INTO collection_job_attempts (
        collection_job_id, attempt_number, status, provider, completed_at
      ) VALUES ($1, 1, 'failed', 'apify', now())
      RETURNING id
    `, [firstJobId]);
    const eventKey = `m7a-event-${Date.now()}-${targetSequence}`;

    await query(`
      INSERT INTO collection_job_events (
        collection_job_id, attempt_id, event_type, event_key
      ) VALUES ($1, $2, 'attempt.failed', $3)
    `, [firstJobId, attempt.rows[0].id, eventKey]);
    await expect(query(`
      INSERT INTO collection_job_events (
        collection_job_id, attempt_id, event_type, event_key
      ) VALUES ($1, $2, 'attempt.failed', $3)
    `, [firstJobId, attempt.rows[0].id, eventKey])).rejects.toMatchObject({ code: '23505' });
    await expect(query(`
      INSERT INTO collection_job_events (
        collection_job_id, attempt_id, event_type
      ) VALUES ($1, $2, 'attempt.mismatched')
    `, [secondJobId, attempt.rows[0].id])).rejects.toMatchObject({ code: '23503' });
  });

  it('cascades attempt/event history when its logical job is deleted', async () => {
    const jobId = await createJob('failed');
    const attempt = await query<{ id: string }>(`
      INSERT INTO collection_job_attempts (
        collection_job_id, attempt_number, status, provider, completed_at
      ) VALUES ($1, 1, 'failed', 'apify', now())
      RETURNING id
    `, [jobId]);
    await query(`
      INSERT INTO collection_job_events (collection_job_id, attempt_id, event_type)
      VALUES ($1, $2, 'attempt.failed')
    `, [jobId, attempt.rows[0].id]);

    await query('DELETE FROM collection_jobs WHERE id = $1', [jobId]);
    const counts = await query<{ attempts: number; events: number }>(`
      SELECT
        (SELECT count(*)::int FROM collection_job_attempts WHERE collection_job_id = $1) AS attempts,
        (SELECT count(*)::int FROM collection_job_events WHERE collection_job_id = $1) AS events
    `, [jobId]);
    expect(counts.rows[0]).toEqual({ attempts: 0, events: 0 });
  });
});
