import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { query } from '../lib/db';
import { GET as feedGet } from '../app/api/workspaces/[workspaceId]/feed/route';
import { GET as filtersGet } from '../app/api/workspaces/[workspaceId]/feed/filters/route';
import * as auth from '../lib/auth';

vi.mock('../lib/auth', () => ({
  getUserFromRequest: vi.fn(),
  checkWorkspaceAuthorization: vi.fn(),
}));

const mockUser = { id: '44444444-4444-4444-4444-444444444444', email: 'feed@sentinela.ai' };

async function callFeed(workspaceId: string, qs = '') {
  const request = new Request(`http://localhost/api/workspaces/${workspaceId}/feed${qs ? `?${qs}` : ''}`);
  const response = await feedGet(request, { params: Promise.resolve({ workspaceId }) });
  return { response, body: await response.json() };
}

async function callFilters(workspaceId: string) {
  const request = new Request(`http://localhost/api/workspaces/${workspaceId}/feed/filters`);
  const response = await filtersGet(request, { params: Promise.resolve({ workspaceId }) });
  return { response, body: await response.json() };
}

describe('Unified Feed', () => {
  let orgId: string;
  let workspaceId: string;
  let sourceId: string;

  let actor1Id: string; // platform_username 'NasaOfficial' (mixed case)
  let actor2Id: string; // platform_username 'spacex_hq'
  let actor3Id: string; // never linked to any entity

  let entity1Id: string; // linked to actor1 via 'nasaofficial'
  let entity2Id: string; // linked to actor2 via 'spacex_hq'
  let entity3Id: string; // linked but no matching actor ever collected

  let contentRecentId: string;
  let contentSearchId: string;
  let contentMiddleId: string;
  let contentOldId: string;
  let contentNoMetricsId: string; // actor2, all-null/zero metrics, no published_at

  // Second, isolated tenant for cross-tenant tests
  let otherOrgId: string;
  let otherWorkspaceId: string;
  let otherSourceId: string;
  let otherEntityId: string;
  let otherActorId: string;

  beforeAll(async () => {
    const orgRes = await query("INSERT INTO organizations (name, slug) VALUES ('Feed Org', 'feed-org') RETURNING id");
    orgId = orgRes.rows[0].id;
    const wsRes = await query("INSERT INTO workspaces (organization_id, name, slug) VALUES ($1, 'Feed Workspace', 'feed-ws') RETURNING id", [orgId]);
    workspaceId = wsRes.rows[0].id;
    const srcRes = await query("INSERT INTO sources (workspace_id, type, name) VALUES ($1, 'instagram', 'Feed Instagram') RETURNING id", [workspaceId]);
    sourceId = srcRes.rows[0].id;

    const a1 = await query(
      `INSERT INTO actors (source_id, external_id, platform_username, display_name) VALUES ($1, 'ext_actor_1', 'NasaOfficial', 'NASA') RETURNING id`,
      [sourceId]
    );
    actor1Id = a1.rows[0].id;
    const a2 = await query(
      `INSERT INTO actors (source_id, external_id, platform_username, display_name) VALUES ($1, 'ext_actor_2', 'spacex_hq', 'SpaceX') RETURNING id`,
      [sourceId]
    );
    actor2Id = a2.rows[0].id;
    const a3 = await query(
      `INSERT INTO actors (source_id, external_id, platform_username, display_name) VALUES ($1, 'ext_actor_3', 'random_actor', 'Random') RETURNING id`,
      [sourceId]
    );
    actor3Id = a3.rows[0].id;

    const e1 = await query(
      "INSERT INTO monitored_entities (workspace_id, entity_type, name) VALUES ($1, 'organization', 'NASA Entity') RETURNING id",
      [workspaceId]
    );
    entity1Id = e1.rows[0].id;
    await query(
      `INSERT INTO entity_source_links (monitored_entity_id, source_id, platform_identifier, is_active) VALUES ($1, $2, 'nasaofficial', true)`,
      [entity1Id, sourceId]
    );

    const e2 = await query(
      "INSERT INTO monitored_entities (workspace_id, entity_type, name) VALUES ($1, 'organization', 'SpaceX Entity') RETURNING id",
      [workspaceId]
    );
    entity2Id = e2.rows[0].id;
    await query(
      `INSERT INTO entity_source_links (monitored_entity_id, source_id, platform_identifier, is_active) VALUES ($1, $2, 'spacex_hq', true)`,
      [entity2Id, sourceId]
    );

    const e3 = await query(
      "INSERT INTO monitored_entities (workspace_id, entity_type, name) VALUES ($1, 'organization', 'Never Collected Entity') RETURNING id",
      [workspaceId]
    );
    entity3Id = e3.rows[0].id;
    await query(
      `INSERT INTO entity_source_links (monitored_entity_id, source_id, platform_identifier, is_active) VALUES ($1, $2, 'never_collected_handle', true)`,
      [entity3Id, sourceId]
    );

    const recent = await query(
      `INSERT INTO contents (source_id, actor_id, external_id, content_type, url, body, media_type, media_urls, current_likes, current_comments_count, published_at)
       VALUES ($1, $2, 'post_recent', 'post', 'https://ig/p/recent', 'Recent launch update', 'image', ARRAY['https://img/recent.jpg'], 10, 2, NOW() - INTERVAL '1 hour')
       RETURNING id`,
      [sourceId, actor1Id]
    );
    contentRecentId = recent.rows[0].id;

    const search = await query(
      `INSERT INTO contents (source_id, actor_id, external_id, content_type, url, body, current_likes, current_comments_count, published_at)
       VALUES ($1, $2, 'post_search', 'post', 'https://ig/p/search', 'Global telemetry test globaltelemetryzzz marker', 3, 1, NOW() - INTERVAL '5 hours')
       RETURNING id`,
      [sourceId, actor1Id]
    );
    contentSearchId = search.rows[0].id;

    const middle = await query(
      `INSERT INTO contents (source_id, actor_id, external_id, content_type, url, body, media_type, media_urls, current_likes, current_comments_count, published_at)
       VALUES ($1, $2, 'post_middle', 'reel', 'https://ig/p/middle', 'Big engagement rocket reel', 'video', ARRAY['https://vid/middle.mp4'], 100, 50, NOW() - INTERVAL '2 days')
       RETURNING id`,
      [sourceId, actor1Id]
    );
    contentMiddleId = middle.rows[0].id;

    const old = await query(
      `INSERT INTO contents (source_id, actor_id, external_id, content_type, url, body, current_likes, current_comments_count, published_at)
       VALUES ($1, $2, 'post_old', 'post', 'https://ig/p/old', 'Old archived post', 5, 1, NOW() - INTERVAL '10 days')
       RETURNING id`,
      [sourceId, actor1Id]
    );
    contentOldId = old.rows[0].id;

    const noMetrics = await query(
      `INSERT INTO contents (source_id, actor_id, external_id, content_type, first_collected_at)
       VALUES ($1, $2, 'post_no_metrics', 'post', NOW() - INTERVAL '3 days')
       RETURNING id`,
      [sourceId, actor2Id]
    );
    contentNoMetricsId = noMetrics.rows[0].id;

    // Isolated second tenant for cross-tenant tests
    const otherOrgRes = await query("INSERT INTO organizations (name, slug) VALUES ('Feed Other Org', 'feed-other-org') RETURNING id");
    otherOrgId = otherOrgRes.rows[0].id;
    const otherWsRes = await query("INSERT INTO workspaces (organization_id, name, slug) VALUES ($1, 'Feed Other Workspace', 'feed-other-ws') RETURNING id", [otherOrgId]);
    otherWorkspaceId = otherWsRes.rows[0].id;
    const otherSrcRes = await query("INSERT INTO sources (workspace_id, type, name) VALUES ($1, 'instagram', 'Other Instagram') RETURNING id", [otherWorkspaceId]);
    otherSourceId = otherSrcRes.rows[0].id;
    const otherActorRes = await query(
      `INSERT INTO actors (source_id, external_id, platform_username) VALUES ($1, 'ext_other_actor', 'other_actor') RETURNING id`,
      [otherSourceId]
    );
    otherActorId = otherActorRes.rows[0].id;
    const otherEntityRes = await query(
      "INSERT INTO monitored_entities (workspace_id, entity_type, name) VALUES ($1, 'organization', 'Other Entity') RETURNING id",
      [otherWorkspaceId]
    );
    otherEntityId = otherEntityRes.rows[0].id;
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

  it('returns 401 without a valid session', async () => {
    vi.spyOn(auth, 'getUserFromRequest').mockRejectedValueOnce(new Error('No token found'));
    const { response, body } = await callFeed(workspaceId);
    expect(response.status).toBe(401);
    expect(body.error).toBe('Unauthorized');
  });

  it('returns 403 for a workspace the user cannot access', async () => {
    vi.spyOn(auth, 'checkWorkspaceAuthorization').mockResolvedValueOnce(false);
    const { response, body } = await callFeed(workspaceId);
    expect(response.status).toBe(403);
    expect(body.error).toBe('Forbidden');
  });

  it('paginates via cursor without duplicating or skipping items, and terminates', async () => {
    const page1 = await callFeed(workspaceId, 'sort=recent&limit=2');
    expect(page1.response.status).toBe(200);
    expect(page1.body.items.length).toBe(2);
    expect(page1.body.has_more).toBe(true);
    expect(page1.body.next_cursor).toBeTruthy();
    const page1Ids = page1.body.items.map((i: any) => i.id);
    expect(page1Ids).toEqual([contentRecentId, contentSearchId]);

    // contentNoMetrics has no published_at, so its effective_time falls back to
    // first_collected_at (~3 days ago) — more recent than contentOld's published_at (10 days ago).
    const page2 = await callFeed(workspaceId, `sort=recent&limit=2&cursor=${encodeURIComponent(page1.body.next_cursor)}`);
    expect(page2.response.status).toBe(200);
    const page2Ids = page2.body.items.map((i: any) => i.id);
    expect(page2Ids).toEqual([contentMiddleId, contentNoMetricsId]);
    for (const id of page2Ids) expect(page1Ids).not.toContain(id);

    const page3 = await callFeed(workspaceId, `sort=recent&limit=2&cursor=${encodeURIComponent(page2.body.next_cursor)}`);
    expect(page3.body.items.map((i: any) => i.id)).toEqual([contentOldId]);
    expect(page3.body.has_more).toBe(false);
    expect(page3.body.next_cursor).toBeNull();
  });

  it('rejects a cursor that does not match the requested sort', async () => {
    const page1 = await callFeed(workspaceId, 'sort=recent&limit=1');
    const { response, body } = await callFeed(workspaceId, `sort=engagement&limit=1&cursor=${encodeURIComponent(page1.body.next_cursor)}`);
    expect(response.status).toBe(400);
    expect(body.error).toBe('Bad Request');
  });

  it('sorts by oldest ascending', async () => {
    const { body } = await callFeed(workspaceId, 'sort=oldest&limit=10&actorId=' + actor1Id);
    expect(body.items.map((i: any) => i.id)).toEqual([contentOldId, contentMiddleId, contentSearchId, contentRecentId]);
  });

  it('sorts by engagement (likes + comments) descending, explicitly not called trending', async () => {
    const { body } = await callFeed(workspaceId, 'sort=engagement&limit=10&actorId=' + actor1Id);
    expect(body.items.map((i: any) => i.id)).toEqual([contentMiddleId, contentRecentId, contentOldId, contentSearchId]);
  });

  it('filters by contentType', async () => {
    const { body } = await callFeed(workspaceId, 'contentType=reel');
    expect(body.items.map((i: any) => i.id)).toEqual([contentMiddleId]);
  });

  it('filters by source type, and returns an empty page for an unknown source', async () => {
    const matching = await callFeed(workspaceId, 'source=instagram&actorId=' + actor1Id);
    expect(matching.body.items.length).toBe(4);

    const empty = await callFeed(workspaceId, 'source=facebook');
    expect(empty.body.items).toEqual([]);
    expect(empty.body.has_more).toBe(false);
  });

  it('filters by dateFrom/dateTo', async () => {
    const dateFrom = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString();
    const { body } = await callFeed(workspaceId, `dateFrom=${encodeURIComponent(dateFrom)}&actorId=${actor1Id}`);
    expect(body.items.map((i: any) => i.id).sort()).toEqual([contentRecentId, contentSearchId].sort());
  });

  it('full-text searches contents.body', async () => {
    const { body } = await callFeed(workspaceId, 'q=globaltelemetryzzz');
    expect(body.items.map((i: any) => i.id)).toEqual([contentSearchId]);
  });

  it('filters by monitored entity, resolving actors via platform_identifier <-> LOWER(platform_username)', async () => {
    const forEntity1 = await callFeed(workspaceId, `entityId=${entity1Id}&sort=oldest`);
    expect(forEntity1.body.items.map((i: any) => i.id)).toEqual([contentOldId, contentMiddleId, contentSearchId, contentRecentId]);

    const forEntity2 = await callFeed(workspaceId, `entityId=${entity2Id}`);
    expect(forEntity2.body.items.map((i: any) => i.id)).toEqual([contentNoMetricsId]);
  });

  it('returns an empty page (not an error) for an entity linked but never collected', async () => {
    const { response, body } = await callFeed(workspaceId, `entityId=${entity3Id}`);
    expect(response.status).toBe(200);
    expect(body.items).toEqual([]);
    expect(body.has_more).toBe(false);
  });

  it('filters by actorId directly', async () => {
    const { body } = await callFeed(workspaceId, `actorId=${actor3Id}`);
    expect(body.items).toEqual([]);
  });

  it('rejects an entityId/actorId that belongs to a different workspace (cross-tenant)', async () => {
    const entityRes = await callFeed(workspaceId, `entityId=${otherEntityId}`);
    expect(entityRes.response.status).toBe(404);

    const actorRes = await callFeed(workspaceId, `actorId=${otherActorId}`);
    expect(actorRes.response.status).toBe(404);
  });

  it('handles content with no media, no views/shares, zero likes/comments and no published_at', async () => {
    const { body } = await callFeed(workspaceId, `actorId=${actor2Id}`);
    const item = body.items[0];
    expect(item.id).toBe(contentNoMetricsId);
    expect(item.media_urls).toEqual([]);
    expect(item.current_views).toBeNull();
    expect(item.current_shares).toBeNull();
    expect(item.current_likes).toBe(0);
    expect(item.current_comments_count).toBe(0);
    expect(item.published_at).toBeNull();
    expect(item.first_collected_at).toBeTruthy();
  });

  it('feed/filters returns only this workspace\'s options', async () => {
    const { response, body } = await callFilters(workspaceId);
    expect(response.status).toBe(200);
    expect(body.sources.map((s: any) => s.type)).toEqual(['instagram']);
    expect(body.contentTypes.sort()).toEqual(['post', 'reel']);
    expect(body.monitoredEntities.map((e: any) => e.id).sort()).toEqual([entity1Id, entity2Id, entity3Id].sort());
    expect(body.monitoredEntities.some((e: any) => e.id === otherEntityId)).toBe(false);
    expect(body.actors.map((a: any) => a.id).sort()).toEqual([actor1Id, actor2Id, actor3Id].sort());
    expect(body.actors.some((a: any) => a.id === otherActorId)).toBe(false);
  });
});
