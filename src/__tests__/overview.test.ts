import { describe, it, expect, beforeAll, afterAll, vi, beforeEach } from 'vitest';
import { query } from '../lib/db';
import { GET } from '../app/api/workspaces/[workspaceId]/overview/route';
import * as auth from '../lib/auth';

vi.mock('../lib/auth', () => ({
  getUserFromRequest: vi.fn(),
  checkWorkspaceAuthorization: vi.fn(),
}));

describe('Workspace Overview Telemetry Dashboard Integration Tests', () => {
  let orgId: string;
  let workspaceId: string;
  let sourceId: string;
  let entityId: string;
  let actorId: string;
  let contentId: string;

  const mockUser = { id: '33333333-3333-3333-3333-333333333333', email: 'overview@sentinela.ai' };

  beforeAll(async () => {
    // 1. Create tenant organization and workspace
    const orgRes = await query(
      "INSERT INTO organizations (name, slug) VALUES ('Overview Org', 'overview-org') RETURNING id"
    );
    orgId = orgRes.rows[0].id;

    const wsRes = await query(
      "INSERT INTO workspaces (organization_id, name, slug) VALUES ($1, 'Overview Workspace', 'overview-ws') RETURNING id",
      [orgId]
    );
    workspaceId = wsRes.rows[0].id;

    // 2. Create source platform
    const srcRes = await query(
      "INSERT INTO sources (workspace_id, type, name) VALUES ($1, 'mock_overview', 'Mock Overview Channel') RETURNING id",
      [workspaceId]
    );
    sourceId = srcRes.rows[0].id;

    // 3. Create monitored entity
    const entRes = await query(
      "INSERT INTO monitored_entities (workspace_id, entity_type, name) VALUES ($1, 'person', 'Target Leader') RETURNING id",
      [workspaceId]
    );
    entityId = entRes.rows[0].id;

    // 4. Create actor profile
    const actRes = await query(
      `INSERT INTO actors (source_id, external_id, platform_username, display_name, current_followers) 
       VALUES ($1, 'actor_overview_1', 'leader1', 'The Leader', 20000) RETURNING id`,
      [sourceId]
    );
    actorId = actRes.rows[0].id;

    // Link actor to entity
    await query(
      `INSERT INTO entity_source_links (monitored_entity_id, source_id, platform_identifier, actor_id)
       VALUES ($1, $2, 'leader1', $3)`,
      [entityId, sourceId, actorId]
    );

    // 5. Create content post
    const contentRes = await query(
      `INSERT INTO contents (source_id, actor_id, external_id, content_type, url, body, current_likes, current_comments_count)
       VALUES ($1, $2, 'post_overview_1', 'post', 'https://post1', 'This is a trending telemetry post.', 500, 50) RETURNING id`,
      [sourceId, actorId]
    );
    contentId = contentRes.rows[0].id;

    // 6. Create historical follower metrics snapshots for actor (Last 7 days growth calculation)
    // Snapshot 1: Oldest followers count (8 days ago) = 18000
    await query(
      `INSERT INTO metric_snapshots (source_id, entity_type, entity_id, metric_name, value, previous_value, captured_at)
       VALUES ($1, 'actor', $2, 'followers', 18000, NULL, NOW() - INTERVAL '8 days')`,
      [sourceId, actorId]
    );
    
    // Snapshot 2: Newest followers count (now) = 20000
    await query(
      `INSERT INTO metric_snapshots (source_id, entity_type, entity_id, metric_name, value, previous_value, captured_at)
       VALUES ($1, 'actor', $2, 'followers', 20000, 18000, NOW())`,
      [sourceId, actorId]
    );

    // 7. Create collection jobs
    await query(
      `INSERT INTO collection_jobs (workspace_id, source_id, job_type, status, target_identifier)
       VALUES ($1, $2, 'profile', 'completed', 'leader1')`,
      [workspaceId, sourceId]
    );
  });

  afterAll(async () => {
    // Clean tables due to FKs
    await query('DELETE FROM metric_snapshots WHERE source_id = $1', [sourceId]);
    await query('DELETE FROM collection_jobs WHERE workspace_id = $1', [workspaceId]);
    await query('DELETE FROM entity_source_links WHERE source_id = $1', [sourceId]);
    await query('DELETE FROM contents WHERE source_id = $1', [sourceId]);
    await query('DELETE FROM actors WHERE source_id = $1', [sourceId]);
    await query('DELETE FROM monitored_entities WHERE workspace_id = $1', [workspaceId]);
    await query('DELETE FROM sources WHERE workspace_id = $1', [workspaceId]);
    await query('DELETE FROM workspaces WHERE id = $1', [workspaceId]);
    await query('DELETE FROM organizations WHERE id = $1', [orgId]);
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should return 401 Unauthorized if request contains no session', async () => {
    vi.spyOn(auth, 'getUserFromRequest').mockRejectedValueOnce(new Error('No token found'));

    const request = new Request(`http://localhost/api/workspaces/${workspaceId}/overview`);
    const response = await GET(request, { params: Promise.resolve({ workspaceId }) });

    expect(response.status).toBe(401);
    const body = await response.json();
    expect(body.error).toBe('Unauthorized');
  });

  it('should return 403 Forbidden if user has no authorization to access workspace', async () => {
    vi.spyOn(auth, 'getUserFromRequest').mockResolvedValueOnce(mockUser);
    vi.spyOn(auth, 'checkWorkspaceAuthorization').mockResolvedValueOnce(false); // unauthorized

    const request = new Request(`http://localhost/api/workspaces/${workspaceId}/overview`);
    const response = await GET(request, { params: Promise.resolve({ workspaceId }) });

    expect(response.status).toBe(403);
    const body = await response.json();
    expect(body.error).toBe('Forbidden');
  });

  it('should return correct telemetry metrics for authorized workspace', async () => {
    vi.spyOn(auth, 'getUserFromRequest').mockResolvedValueOnce(mockUser);
    vi.spyOn(auth, 'checkWorkspaceAuthorization').mockResolvedValueOnce(true); // authorized

    const request = new Request(`http://localhost/api/workspaces/${workspaceId}/overview`);
    const response = await GET(request, { params: Promise.resolve({ workspaceId }) });

    expect(response.status).toBe(200);
    const data = await response.json();

    // Verify counters
    expect(data.monitoredEntitiesCount).toBe(1);
    expect(data.connectedSourcesCount).toBe(1);
    expect(data.collectedContent24h).toBe(1);

    // Verify recent job logs
    expect(data.recentJobs.length).toBe(1);
    expect(data.recentJobs[0].status).toBe('completed');
    expect(data.recentJobs[0].job_type).toBe('profile');

    // Verify trending post details
    expect(data.topEngagementContent.length).toBe(1);
    expect(data.topEngagementContent[0].body).toBe('This is a trending telemetry post.');
    expect(data.topEngagementContent[0].current_likes).toBe(500);

    // Verify actor follower growth calculation
    expect(data.actorGrowth.length).toBe(1);
    expect(data.actorGrowth[0].actor_id).toBe(actorId);
    expect(data.actorGrowth[0].baseline_value).toBe(18000);
    expect(data.actorGrowth[0].last_value).toBe(20000);
    expect(data.actorGrowth[0].growth_delta).toBe(2000); // 20000 - 18000
    expect(data.actorGrowth[0].growth_percentage).toBe(11.11); // (2000/18000) * 100
  });

  it('should handle workspaces with empty data collections gracefully', async () => {
    // Create an empty workspace
    const wsResEmpty = await query(
      "INSERT INTO workspaces (organization_id, name, slug) VALUES ($1, 'Empty Workspace', 'empty-ws') RETURNING id",
      [orgId]
    );
    const emptyWorkspaceId = wsResEmpty.rows[0].id;

    try {
      vi.spyOn(auth, 'getUserFromRequest').mockResolvedValueOnce(mockUser);
      vi.spyOn(auth, 'checkWorkspaceAuthorization').mockResolvedValueOnce(true);

      const request = new Request(`http://localhost/api/workspaces/${emptyWorkspaceId}/overview`);
      const response = await GET(request, { params: Promise.resolve({ workspaceId: emptyWorkspaceId }) });

      expect(response.status).toBe(200);
      const data = await response.json();

      expect(data.monitoredEntitiesCount).toBe(0);
      expect(data.connectedSourcesCount).toBe(0);
      expect(data.collectedContent24h).toBe(0);
      expect(data.recentJobs.length).toBe(0);
      expect(data.actorGrowth.length).toBe(0);
      expect(data.topEngagementContent.length).toBe(0);
      expect(data.hasSufficientHistory).toBe(false);
    } finally {
      await query('DELETE FROM workspaces WHERE id = $1', [emptyWorkspaceId]);
    }
  });
});
