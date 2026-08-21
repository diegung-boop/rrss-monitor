import { describe, it, expect, beforeAll, afterAll, vi, beforeEach } from 'vitest';
import { query } from '../lib/db';
import { POST as triggerCollect } from '../app/api/workspaces/[workspaceId]/monitored-entities/[entityId]/collect/route';
import { GET as getJobStatus } from '../app/api/workspaces/[workspaceId]/jobs/[jobId]/route';
import { ApifyCollector } from '../collectors/apify/client';
import * as auth from '../lib/auth';

vi.mock('../lib/auth', () => ({
  getUserFromRequest: vi.fn(),
  checkWorkspaceAuthorization: vi.fn(),
}));

describe('Manual Collection & Concurrency Tests', () => {
  vi.setConfig({ testTimeout: 30_000 });

  let orgId: string;
  let workspaceId: string;
  let entityId: string;
  let sourceId: string;
  const mockUser = { id: '55555555-5555-5555-5555-555555555555', email: 'user@sentinela.ai' };

  beforeAll(async () => {
    // 1. Create org & workspace
    const orgRes = await query("INSERT INTO organizations (name, slug) VALUES ('Test Org 3', 'org-3') RETURNING id");
    orgId = orgRes.rows[0].id;
    const wsRes = await query("INSERT INTO workspaces (organization_id, name, slug) VALUES ($1, 'Workspace 3', 'ws-3') RETURNING id", [orgId]);
    workspaceId = wsRes.rows[0].id;

    // 2. Organization membership
    await query("INSERT INTO organization_memberships (organization_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, mockUser.id]);

    // 3. Create active source
    const sourceRes = await query(
      `INSERT INTO sources (workspace_id, type, config) 
       VALUES ($1, 'instagram', '{"actorId": "apify/instagram-scraper"}') RETURNING id`,
      [workspaceId]
    );
    sourceId = sourceRes.rows[0].id;

    // 4. Create active monitored entity
    const entityRes = await query(
      "INSERT INTO monitored_entities (workspace_id, entity_type, name, is_active) VALUES ($1, 'person', 'Target Leader 3', true) RETURNING id",
      [workspaceId]
    );
    entityId = entityRes.rows[0].id;

    // 5. Link entity to source
    await query(
      `INSERT INTO entity_source_links (monitored_entity_id, source_id, platform_identifier, is_active)
       VALUES ($1, $2, 'nasa_collect_test', true)`,
      [entityId, sourceId]
    );
  });

  afterAll(async () => {
    // Cleanup
    await query("DELETE FROM organization_memberships WHERE organization_id = $1", [orgId]);
    await query("DELETE FROM collection_jobs WHERE workspace_id = $1", [workspaceId]);
    await query("DELETE FROM entity_source_links WHERE monitored_entity_id = $1", [entityId]);
    await query("DELETE FROM monitored_entities WHERE workspace_id = $1", [workspaceId]);
    await query("DELETE FROM sources WHERE workspace_id = $1", [workspaceId]);
    await query("DELETE FROM workspaces WHERE id = $1", [workspaceId]);
    await query("DELETE FROM organizations WHERE id = $1", [orgId]);
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should successfully dispatch a manual collection job', async () => {
    vi.spyOn(auth, 'getUserFromRequest').mockResolvedValue(mockUser);
    vi.spyOn(auth, 'checkWorkspaceAuthorization').mockResolvedValue(true);

    const startRunSpy = vi.spyOn(ApifyCollector.prototype, 'startRun').mockResolvedValueOnce({
      provider: 'mock_provider',
      providerRunId: 'run-manual-success-999'
    });

    const req = new Request(`http://localhost/api/workspaces/${workspaceId}/monitored-entities/${entityId}/collect`, {
      method: 'POST'
    });

    const response = await triggerCollect(req, { params: Promise.resolve({ workspaceId, entityId }) });
    expect(response.status).toBe(202);
    const body = await response.json();
    expect(body.job_id).toBeDefined();
    expect(body.status).toBe('dispatched');

    expect(startRunSpy).toHaveBeenCalledTimes(1);

    // Verify polling endpoint yields correct status
    const reqPoll = new Request(`http://localhost/api/workspaces/${workspaceId}/jobs/${body.job_id}`);
    const resPoll = await getJobStatus(reqPoll, { params: Promise.resolve({ workspaceId, jobId: body.job_id }) });
    expect(resPoll.status).toBe(200);
    const bodyPoll = await resPoll.json();
    expect(bodyPoll.job.status).toBe('dispatched');
    expect(bodyPoll.job.provider_run_id).toBe('run-manual-success-999');

    // Clean up created job for next tests
    await query("DELETE FROM collection_jobs WHERE id = $1", [body.job_id]);
  });

  it('should handle simultaneous concurrent web requests atomic and dispatch exactly once', async () => {
    vi.spyOn(auth, 'getUserFromRequest').mockResolvedValue(mockUser);
    vi.spyOn(auth, 'checkWorkspaceAuthorization').mockResolvedValue(true);

    // Mock startRun to accept execution
    const startRunSpy = vi.spyOn(ApifyCollector.prototype, 'startRun').mockResolvedValue({
      provider: 'mock_provider',
      providerRunId: 'run-manual-concurrent-888'
    });

    // Fire 3 simultaneous trigger requests using Promise.all
    const promises = Array.from({ length: 3 }).map(() => {
      const req = new Request(`http://localhost/api/workspaces/${workspaceId}/monitored-entities/${entityId}/collect`, {
        method: 'POST'
      });
      return triggerCollect(req, { params: Promise.resolve({ workspaceId, entityId }) });
    });

    const responses = await Promise.all(promises);

    // Assert that all responses returned 202 Accepted
    for (const res of responses) {
      expect(res.status).toBe(202);
    }

    const bodies = await Promise.all(responses.map(r => r.json()));

    // Assert that all resolved with the EXACT SAME job_id
    const jobIds = bodies.map(b => b.job_id);
    const uniqueJobIds = Array.from(new Set(jobIds));
    expect(uniqueJobIds.length).toBe(1);

    // Assert that only ONE call to Apify startRun occurred
    expect(startRunSpy).toHaveBeenCalledTimes(1);

    // Assert that only ONE job record exists in the database
    const jobsInDb = await query("SELECT id, status FROM collection_jobs WHERE workspace_id = $1", [workspaceId]);
    expect(jobsInDb.rows.length).toBe(1);
    expect(jobsInDb.rows[0].id).toBe(uniqueJobIds[0]);
  });
});
