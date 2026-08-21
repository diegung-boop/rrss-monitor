import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { query } from '../lib/db';
import { GET as jobsGet } from '../app/api/workspaces/[workspaceId]/jobs/route';
import { GET as filtersGet } from '../app/api/workspaces/[workspaceId]/jobs/filters/route';
import { GET as jobDetailGet } from '../app/api/workspaces/[workspaceId]/jobs/[jobId]/route';
import * as auth from '../lib/auth';

vi.mock('../lib/auth', () => ({
  getUserFromRequest: vi.fn(),
  checkWorkspaceAuthorization: vi.fn(),
}));

const mockUser = { id: '66666666-6666-6666-6666-666666666666', email: 'jobs@sentinela.ai' };

async function callJobs(workspaceId: string, qs = '') {
  const request = new Request(`http://localhost/api/workspaces/${workspaceId}/jobs${qs ? `?${qs}` : ''}`);
  const response = await jobsGet(request, { params: Promise.resolve({ workspaceId }) });
  return { response, body: await response.json() };
}

async function callFilters(workspaceId: string) {
  const request = new Request(`http://localhost/api/workspaces/${workspaceId}/jobs/filters`);
  const response = await filtersGet(request, { params: Promise.resolve({ workspaceId }) });
  return { response, body: await response.json() };
}

async function callJobDetail(workspaceId: string, jobId: string) {
  const request = new Request(`http://localhost/api/workspaces/${workspaceId}/jobs/${jobId}`);
  const response = await jobDetailGet(request, { params: Promise.resolve({ workspaceId, jobId }) });
  return { response, body: await response.json() };
}

describe('Collection Jobs', () => {
  let orgId: string;
  let workspaceId: string;
  let sourceId: string;
  let entityId: string;

  let job1Id: string; // completed, with result_summary, resolvable entity, duration
  let job2Id: string; // failed, with error_message
  let job3Id: string; // pending, retry_count=2 (the "stuck" case), no started_at
  let job4Id: string; // dispatched, started_at set, no completed_at (elapsed)
  let job5Id: string; // partial, target with no matching entity link
  let job6Id: string; // different provider

  let otherOrgId: string;
  let otherWorkspaceId: string;
  let otherJobId: string;

  beforeAll(async () => {
    const orgRes = await query("INSERT INTO organizations (name, slug) VALUES ('Jobs Org', 'jobs-org') RETURNING id");
    orgId = orgRes.rows[0].id;
    const wsRes = await query("INSERT INTO workspaces (organization_id, name, slug) VALUES ($1, 'Jobs Workspace', 'jobs-ws') RETURNING id", [orgId]);
    workspaceId = wsRes.rows[0].id;
    const srcRes = await query("INSERT INTO sources (workspace_id, type, name) VALUES ($1, 'instagram', 'Jobs Instagram') RETURNING id", [workspaceId]);
    sourceId = srcRes.rows[0].id;

    const entRes = await query(
      "INSERT INTO monitored_entities (workspace_id, entity_type, name) VALUES ($1, 'organization', 'NASA Entity') RETURNING id",
      [workspaceId]
    );
    entityId = entRes.rows[0].id;
    await query(
      `INSERT INTO entity_source_links (monitored_entity_id, source_id, platform_identifier, is_active) VALUES ($1, $2, 'nasa', true)`,
      [entityId, sourceId]
    );

    const j1 = await query(
      `INSERT INTO collection_jobs (workspace_id, source_id, job_type, status, target_identifier, provider, provider_run_id, result_summary, retry_count, max_retries, started_at, completed_at, created_at)
       VALUES ($1, $2, 'posts', 'completed', 'nasa', 'apify', 'run_abc123',
         '{"rawReceived":12,"rawCreated":10,"rawSkipped":2,"rawFailed":0,"actorsProcessed":1,"contentsProcessed":10,"interactionsProcessed":0}'::jsonb,
         0, 3, NOW() - INTERVAL '10 minutes', NOW() - INTERVAL '5 minutes', NOW() - INTERVAL '10 days')
       RETURNING id`,
      [workspaceId, sourceId]
    );
    job1Id = j1.rows[0].id;

    const j2 = await query(
      `INSERT INTO collection_jobs (workspace_id, source_id, job_type, status, target_identifier, provider, error_message, retry_count, max_retries, started_at, completed_at, created_at)
       VALUES ($1, $2, 'posts', 'failed', 'nasa', 'apify', 'Instagram Profile not found (404)', 0, 3, NOW() - INTERVAL '20 minutes', NOW() - INTERVAL '19 minutes', NOW() - INTERVAL '9 days')
       RETURNING id`,
      [workspaceId, sourceId]
    );
    job2Id = j2.rows[0].id;

    const j3 = await query(
      `INSERT INTO collection_jobs (workspace_id, source_id, job_type, status, target_identifier, provider, error_message, retry_count, max_retries, next_attempt_at, created_at)
       VALUES ($1, $2, 'posts', 'pending', 'nasa', 'apify', 'Attempt 2 failed: Rate limit exceeded (429)', 2, 3, NOW() + INTERVAL '5 minutes', NOW() - INTERVAL '8 days')
       RETURNING id`,
      [workspaceId, sourceId]
    );
    job3Id = j3.rows[0].id;

    const j4 = await query(
      `INSERT INTO collection_jobs (workspace_id, source_id, job_type, status, target_identifier, provider, provider_run_id, retry_count, max_retries, started_at, created_at)
       VALUES ($1, $2, 'posts', 'dispatched', 'nasa_dispatched', 'apify', 'run_xyz789', 0, 3, NOW() - INTERVAL '2 minutes', NOW() - INTERVAL '7 days')
       RETURNING id`,
      [workspaceId, sourceId]
    );
    job4Id = j4.rows[0].id;

    const j5 = await query(
      `INSERT INTO collection_jobs (workspace_id, source_id, job_type, status, target_identifier, provider, retry_count, max_retries, started_at, completed_at, created_at)
       VALUES ($1, $2, 'posts', 'partial', 'spacex_unlinked', 'apify', 0, 3, NOW() - INTERVAL '30 minutes', NOW() - INTERVAL '25 minutes', NOW() - INTERVAL '6 days')
       RETURNING id`,
      [workspaceId, sourceId]
    );
    job5Id = j5.rows[0].id;

    const j6 = await query(
      `INSERT INTO collection_jobs (workspace_id, source_id, job_type, status, target_identifier, provider, retry_count, max_retries, started_at, completed_at, created_at)
       VALUES ($1, $2, 'posts', 'completed', 'nasa', 'custom_provider', 0, 3, NOW() - INTERVAL '40 minutes', NOW() - INTERVAL '35 minutes', NOW() - INTERVAL '5 days')
       RETURNING id`,
      [workspaceId, sourceId]
    );
    job6Id = j6.rows[0].id;

    const attempts = await query<{ id: string; collection_job_id: string; attempt_number: number }>(`
      INSERT INTO collection_job_attempts (
        collection_job_id, attempt_number, status, provider, provider_run_id,
        provider_status, processing_stage, processing_retry_count,
        dispatch_started_at, dispatched_at, processing_started_at, completed_at,
        failure_stage, failure_code, error_message, retryable
      ) VALUES
        ($1, 1, 'succeeded', 'apify', 'run_abc123', 'SUCCEEDED', 'completed', 0,
          now() - interval '10 minutes', now() - interval '9 minutes', now() - interval '6 minutes', now() - interval '5 minutes',
          NULL, NULL, NULL, NULL),
        ($2, 1, 'failed', 'apify', NULL, NULL, NULL, 0,
          now() - interval '20 minutes', NULL, NULL, now() - interval '19 minutes',
          'dispatch', 'profile_not_found', 'Instagram Profile not found (404)', false),
        ($3, 1, 'failed', 'apify', NULL, NULL, NULL, 0,
          now() - interval '8 days', NULL, NULL, now() - interval '8 days' + interval '1 minute',
          'dispatch', 'provider_rate_limited', 'Rate limit exceeded (429)', true),
        ($3, 2, 'failed', 'apify', NULL, NULL, NULL, 0,
          now() - interval '7 days', NULL, NULL, now() - interval '7 days' + interval '1 minute',
          'dispatch', 'provider_rate_limited', 'Rate limit exceeded (429)', true),
        ($4, 1, 'dispatched', 'apify', 'run_xyz789', 'RUNNING', NULL, 0,
          now() - interval '2 minutes', now() - interval '2 minutes', NULL, NULL,
          NULL, NULL, NULL, NULL),
        ($5, 1, 'partial', 'apify', 'run_spacex_unlinked', 'SUCCEEDED', 'completed', 0,
          now() - interval '30 minutes', now() - interval '29 minutes', now() - interval '26 minutes', now() - interval '25 minutes',
          NULL, NULL, NULL, NULL),
        ($6, 1, 'succeeded', 'custom_provider', 'run_custom_nasa', 'SUCCEEDED', 'completed', 0,
          now() - interval '40 minutes', now() - interval '39 minutes', now() - interval '36 minutes', now() - interval '35 minutes',
          NULL, NULL, NULL, NULL)
      RETURNING id, collection_job_id, attempt_number
    `, [job1Id, job2Id, job3Id, job4Id, job5Id, job6Id]);

    const job1Attempt = attempts.rows.find((row) => row.collection_job_id === job1Id)!;
    const job3Attempt2 = attempts.rows.find((row) => (
      row.collection_job_id === job3Id && row.attempt_number === 2
    ))!;
    await query(`
      INSERT INTO collection_job_events (
        collection_job_id, attempt_id, event_type, event_key, stage,
        from_status, to_status, details, created_at
      ) VALUES
        ($1, $2, 'attempt.dispatch_claimed', $3, 'dispatch', 'pending', 'dispatching', '{"attemptNumber":1}'::jsonb, now() - interval '10 minutes'),
        ($1, $2, 'attempt.completed', $4, 'processing', 'processing', 'succeeded', '{"rawProcessed":10}'::jsonb, now() - interval '5 minutes'),
        ($5, $6, 'attempt.retry_scheduled', $7, 'dispatch', 'dispatching', 'pending', '{"retryable":true}'::jsonb, now() - interval '7 days' + interval '1 minute')
    `, [
      job1Id,
      job1Attempt.id,
      `test-job:${job1Id}:claimed`,
      `test-job:${job1Id}:completed`,
      job3Id,
      job3Attempt2.id,
      `test-job:${job3Id}:retry`,
    ]);

    const otherOrgRes = await query("INSERT INTO organizations (name, slug) VALUES ('Jobs Other Org', 'jobs-other-org') RETURNING id");
    otherOrgId = otherOrgRes.rows[0].id;
    const otherWsRes = await query("INSERT INTO workspaces (organization_id, name, slug) VALUES ($1, 'Jobs Other WS', 'jobs-other-ws') RETURNING id", [otherOrgId]);
    otherWorkspaceId = otherWsRes.rows[0].id;
    const otherSrcRes = await query("INSERT INTO sources (workspace_id, type, name) VALUES ($1, 'instagram', 'Other IG') RETURNING id", [otherWorkspaceId]);
    const otherJobRes = await query(
      `INSERT INTO collection_jobs (workspace_id, source_id, job_type, status, target_identifier) VALUES ($1, $2, 'posts', 'completed', 'other_target') RETURNING id`,
      [otherWorkspaceId, otherSrcRes.rows[0].id]
    );
    otherJobId = otherJobRes.rows[0].id;
  });

  afterAll(async () => {
    await query('DELETE FROM organizations WHERE id = $1', [orgId]);
    await query('DELETE FROM organizations WHERE id = $1', [otherOrgId]);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(auth, 'getUserFromRequest').mockResolvedValue(mockUser);
    vi.spyOn(auth, 'checkWorkspaceAuthorization').mockResolvedValue(true);
  });

  describe('GET .../jobs', () => {
    it('returns 401 without a valid session', async () => {
      vi.spyOn(auth, 'getUserFromRequest').mockRejectedValueOnce(new Error('No token found'));
      const { response, body } = await callJobs(workspaceId);
      expect(response.status).toBe(401);
      expect(body.error).toBe('Unauthorized');
    });

    it('returns 403 for a workspace the user cannot access', async () => {
      vi.spyOn(auth, 'checkWorkspaceAuthorization').mockResolvedValueOnce(false);
      const { response, body } = await callJobs(workspaceId);
      expect(response.status).toBe(403);
      expect(body.error).toBe('Forbidden');
    });

    it('paginates via cursor, most-recent-first, without duplicating or skipping', async () => {
      const page1 = await callJobs(workspaceId, 'limit=2');
      expect(page1.body.items.map((i: any) => i.id)).toEqual([job6Id, job5Id]);
      expect(page1.body.has_more).toBe(true);

      const page2 = await callJobs(workspaceId, `limit=2&cursor=${encodeURIComponent(page1.body.next_cursor)}`);
      expect(page2.body.items.map((i: any) => i.id)).toEqual([job4Id, job3Id]);

      const page3 = await callJobs(workspaceId, `limit=2&cursor=${encodeURIComponent(page2.body.next_cursor)}`);
      expect(page3.body.items.map((i: any) => i.id)).toEqual([job2Id, job1Id]);
      expect(page3.body.has_more).toBe(false);
      expect(page3.body.next_cursor).toBeNull();
    });

    it('filters by status', async () => {
      const { body } = await callJobs(workspaceId, 'status=pending');
      expect(body.items.map((i: any) => i.id)).toEqual([job3Id]);
    });

    it('filters by source, and returns an empty page for an unknown source', async () => {
      const matching = await callJobs(workspaceId, 'source=instagram');
      expect(matching.body.items.length).toBe(6);
      const empty = await callJobs(workspaceId, 'source=facebook');
      expect(empty.body.items).toEqual([]);
      expect(empty.body.has_more).toBe(false);
    });

    it('filters by provider', async () => {
      const { body } = await callJobs(workspaceId, 'provider=custom_provider');
      expect(body.items.map((i: any) => i.id)).toEqual([job6Id]);
    });

    it('filters by target', async () => {
      const { body } = await callJobs(workspaceId, 'target=spacex_unlinked');
      expect(body.items.map((i: any) => i.id)).toEqual([job5Id]);
    });

    it('filters by date range on created_at', async () => {
      const dateFrom = new Date(Date.now() - 6.5 * 24 * 3600 * 1000).toISOString();
      const dateTo = new Date(Date.now() - 4.5 * 24 * 3600 * 1000).toISOString();
      const { body } = await callJobs(workspaceId, `dateFrom=${encodeURIComponent(dateFrom)}&dateTo=${encodeURIComponent(dateTo)}`);
      expect(body.items.map((i: any) => i.id).sort()).toEqual([job5Id, job6Id].sort());
    });

    it('computes duration_ms only when both started_at and completed_at exist', async () => {
      const { body } = await callJobs(workspaceId, 'target=nasa&status=completed');
      const item = body.items.find((i: any) => i.id === job1Id);
      expect(item.duration_ms).toBeGreaterThanOrEqual(4 * 60 * 1000);
      expect(item.duration_ms).toBeLessThanOrEqual(6 * 60 * 1000);
      expect(item.elapsed_ms).toBeNull();
    });

    it('computes elapsed_ms (not duration_ms) for a started-but-not-completed job', async () => {
      const { body } = await callJobs(workspaceId, 'status=dispatched');
      const item = body.items.find((i: any) => i.id === job4Id);
      expect(item.duration_ms).toBeNull();
      expect(item.elapsed_ms).toBeGreaterThan(0);
    });

    it('has neither duration_ms nor elapsed_ms when started_at is absent (pending, never dispatched)', async () => {
      const { body } = await callJobs(workspaceId, 'status=pending');
      const item = body.items[0];
      expect(item.duration_ms).toBeNull();
      expect(item.elapsed_ms).toBeNull();
      expect(item.retry_count).toBe(2);
      expect(item.max_retries).toBe(3);
      expect(item.retry_budget).toEqual({
        used: 2,
        remaining: 1,
        additional_retries: 3,
        maximum_attempts: 4,
      });
      expect(item.attempt_count).toBe(2);
      expect(item.current_attempt).toEqual(expect.objectContaining({
        attempt_number: 2,
        status: 'failed',
        provider: 'apify',
        failure_code: 'provider_rate_limited',
      }));
      expect(new Date(item.next_attempt_at).getTime()).toBeGreaterThan(Date.now());
    });

    it('resolves the monitored entity when the target matches an active entity_source_link', async () => {
      const { body } = await callJobs(workspaceId, 'target=nasa&status=completed&provider=apify');
      const item = body.items.find((i: any) => i.id === job1Id);
      expect(item.entity).toEqual(expect.objectContaining({ id: entityId, name: 'NASA Entity' }));
    });

    it('leaves entity null when the target has no matching entity_source_link (does not invent a link)', async () => {
      const { body } = await callJobs(workspaceId, 'target=spacex_unlinked');
      expect(body.items[0].entity).toBeNull();
    });

    it('omits result_summary_totals for jobs that never completed', async () => {
      const { body } = await callJobs(workspaceId, 'status=failed');
      expect(body.items[0].result_summary_totals).toBeNull();
    });

    it('does not leak jobs from another workspace', async () => {
      const { body } = await callJobs(workspaceId, 'limit=50');
      expect(body.items.some((i: any) => i.id === otherJobId)).toBe(false);
    });
  });

  describe('GET .../jobs/filters', () => {
    it('returns only distinct values actually present in this workspace', async () => {
      const { response, body } = await callFilters(workspaceId);
      expect(response.status).toBe(200);
      expect(body.statuses.sort()).toEqual(['completed', 'dispatched', 'failed', 'partial', 'pending'].sort());
      expect(body.sources.map((s: any) => s.type)).toEqual(['instagram']);
      expect(body.providers.sort()).toEqual(['apify', 'custom_provider'].sort());
      expect(body.targets.sort()).toEqual(['nasa', 'nasa_dispatched', 'spacex_unlinked'].sort());
    });
  });

  describe('GET .../jobs/[jobId] (extended detail)', () => {
    it('returns 404 for a job in another workspace', async () => {
      const { response } = await callJobDetail(workspaceId, otherJobId);
      expect(response.status).toBe(404);
    });

    it('returns the full job with source, entity, attempts, events, result_summary, and duration', async () => {
      const { response, body } = await callJobDetail(workspaceId, job1Id);
      expect(response.status).toBe(200);
      expect(body.job.id).toBe(job1Id);
      expect(body.job.source).toEqual({ type: 'instagram', name: 'Jobs Instagram' });
      expect(body.job.entity).toEqual(expect.objectContaining({ id: entityId, name: 'NASA Entity' }));
      expect(body.job.result_summary).toEqual(
        expect.objectContaining({ rawReceived: 12, rawCreated: 10, rawSkipped: 2, rawFailed: 0 })
      );
      expect(body.job.duration_ms).toBeGreaterThan(0);
      expect(body.job.elapsed_ms).toBeNull();
      expect(body.job.attempt_count).toBe(1);
      expect(body.job.current_attempt).toEqual(expect.objectContaining({
        attempt_number: 1,
        status: 'succeeded',
        provider_run_id: 'run_abc123',
        processing_stage: 'completed',
      }));
      expect(body.job.attempts).toHaveLength(1);
      expect(body.job.events.map((event: any) => event.event_type)).toEqual([
        'attempt.dispatch_claimed',
        'attempt.completed',
      ]);
      expect(body.job.retry_budget).toEqual({
        used: 0,
        remaining: 3,
        additional_retries: 3,
        maximum_attempts: 4,
      });
    });

    it('exposes the full error_message, next retry, attempt history, and retry budget for pending work', async () => {
      const { body } = await callJobDetail(workspaceId, job3Id);
      expect(body.job.status).toBe('pending');
      expect(body.job.retry_count).toBe(2);
      expect(body.job.max_retries).toBe(3);
      expect(body.job.error_message).toBe('Attempt 2 failed: Rate limit exceeded (429)');
      expect(body.job.duration_ms).toBeNull();
      expect(body.job.elapsed_ms).toBeNull();
      expect(body.job.attempts.map((attempt: any) => attempt.attempt_number)).toEqual([2, 1]);
      expect(body.job.current_attempt.failure_code).toBe('provider_rate_limited');
      expect(body.job.events[0]).toEqual(expect.objectContaining({
        event_type: 'attempt.retry_scheduled',
        attempt_id: body.job.current_attempt.id,
      }));
      expect(body.job.retry_budget.remaining).toBe(1);
      expect(new Date(body.job.next_attempt_at).getTime()).toBeGreaterThan(Date.now());
    });
  });
});
