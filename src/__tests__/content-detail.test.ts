import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { query } from '../lib/db';
import { GET as contentGet } from '../app/api/workspaces/[workspaceId]/contents/[contentId]/route';
import { GET as interactionsGet } from '../app/api/workspaces/[workspaceId]/contents/[contentId]/interactions/route';
import * as auth from '../lib/auth';

vi.mock('../lib/auth', () => ({
  getUserFromRequest: vi.fn(),
  checkWorkspaceAuthorization: vi.fn(),
}));

const mockUser = { id: '55555555-5555-5555-5555-555555555555', email: 'content-detail@sentinela.ai' };

async function callContent(workspaceId: string, contentId: string) {
  const request = new Request(`http://localhost/api/workspaces/${workspaceId}/contents/${contentId}`);
  const response = await contentGet(request, { params: Promise.resolve({ workspaceId, contentId }) });
  return { response, body: await response.json() };
}

async function callInteractions(workspaceId: string, contentId: string, qs = '') {
  const request = new Request(`http://localhost/api/workspaces/${workspaceId}/contents/${contentId}/interactions${qs ? `?${qs}` : ''}`);
  const response = await interactionsGet(request, { params: Promise.resolve({ workspaceId, contentId }) });
  return { response, body: await response.json() };
}

describe('Content Detail', () => {
  let orgId: string;
  let workspaceId: string;
  let sourceId: string;
  let actor1Id: string; // content author
  let actor2Id: string; // resolved comment author

  let content1Id: string; // full data: media, sufficient likes history, insufficient comments_count history, no views history
  let content2Id: string; // no media, no interactions, no metric history at all

  let interactionAId: string; // resolved actor, 20 likes, 20h ago
  let interactionBId: string; // unresolved actor w/ username fallback, 5 likes, 18h ago
  let interactionCId: string; // resolved actor, 2 likes, 10h ago
  let interactionDId: string; // unresolved actor, no username (external id fallback), 100 likes, 5h ago, no body

  let otherOrgId: string;
  let otherWorkspaceId: string;
  let otherContentId: string;

  beforeAll(async () => {
    const orgRes = await query("INSERT INTO organizations (name, slug) VALUES ('Content Detail Org', 'content-detail-org') RETURNING id");
    orgId = orgRes.rows[0].id;
    const wsRes = await query("INSERT INTO workspaces (organization_id, name, slug) VALUES ($1, 'Content Detail WS', 'content-detail-ws') RETURNING id", [orgId]);
    workspaceId = wsRes.rows[0].id;
    const srcRes = await query("INSERT INTO sources (workspace_id, type, name) VALUES ($1, 'instagram', 'CD Instagram') RETURNING id", [workspaceId]);
    sourceId = srcRes.rows[0].id;

    const a1 = await query(
      `INSERT INTO actors (source_id, external_id, platform_username, display_name) VALUES ($1, 'cd_actor_1', 'author1', 'Author One') RETURNING id`,
      [sourceId]
    );
    actor1Id = a1.rows[0].id;
    const a2 = await query(
      `INSERT INTO actors (source_id, external_id, platform_username, display_name, avatar_url) VALUES ($1, 'cd_actor_2', 'commenter1', 'Commenter One', 'https://avatar/commenter1') RETURNING id`,
      [sourceId]
    );
    actor2Id = a2.rows[0].id;

    const c1 = await query(
      `INSERT INTO contents (source_id, actor_id, external_id, content_type, url, body, media_type, media_urls, current_likes, current_comments_count, current_views, published_at)
       VALUES ($1, $2, 'cd_post_1', 'post', 'https://ig/p/cd1', 'Full content body', 'carousel', ARRAY['https://img/1.jpg','https://img/2.jpg'], 50, 3, 100, NOW() - INTERVAL '1 day')
       RETURNING id`,
      [sourceId, actor1Id]
    );
    content1Id = c1.rows[0].id;

    const c2 = await query(
      `INSERT INTO contents (source_id, actor_id, external_id, content_type, current_likes, current_comments_count)
       VALUES ($1, $2, 'cd_post_2', 'post', 0, 0)
       RETURNING id`,
      [sourceId, actor1Id]
    );
    content2Id = c2.rows[0].id;

    // Metric history: likes has 3 points (sufficient), comments_count has 1 point (insufficient), views has 0 points.
    await query(
      `INSERT INTO metric_snapshots (source_id, entity_type, entity_id, metric_name, value, captured_at) VALUES
       ($1, 'content', $2, 'likes', 10, NOW() - INTERVAL '3 days'),
       ($1, 'content', $2, 'likes', 30, NOW() - INTERVAL '2 days'),
       ($1, 'content', $2, 'likes', 50, NOW() - INTERVAL '1 day'),
       ($1, 'content', $2, 'comments_count', 3, NOW() - INTERVAL '1 day')`,
      [sourceId, content1Id]
    );

    const iA = await query(
      `INSERT INTO interactions (source_id, content_id, actor_id, external_id, body, current_likes, published_at)
       VALUES ($1, $2, $3, 'cd_int_a', 'Nice post!', 20, NOW() - INTERVAL '20 hours') RETURNING id`,
      [sourceId, content1Id, actor2Id]
    );
    interactionAId = iA.rows[0].id;

    const iB = await query(
      `INSERT INTO interactions (source_id, content_id, actor_id, external_id, body, author_username, author_external_id, current_likes, published_at)
       VALUES ($1, $2, NULL, 'cd_int_b', 'Great!', 'anon_user', 'ext_anon_1', 5, NOW() - INTERVAL '18 hours') RETURNING id`,
      [sourceId, content1Id]
    );
    interactionBId = iB.rows[0].id;

    const iC = await query(
      `INSERT INTO interactions (source_id, content_id, actor_id, external_id, body, current_likes, published_at)
       VALUES ($1, $2, $3, 'cd_int_c', 'Second comment', 2, NOW() - INTERVAL '10 hours') RETURNING id`,
      [sourceId, content1Id, actor2Id]
    );
    interactionCId = iC.rows[0].id;

    const iD = await query(
      `INSERT INTO interactions (source_id, content_id, actor_id, external_id, author_external_id, current_likes, published_at)
       VALUES ($1, $2, NULL, 'cd_int_d', 'ext_anon_2', 100, NOW() - INTERVAL '5 hours') RETURNING id`,
      [sourceId, content1Id]
    );
    interactionDId = iD.rows[0].id;

    // Isolated cross-tenant workspace/content
    const otherOrgRes = await query("INSERT INTO organizations (name, slug) VALUES ('CD Other Org', 'cd-other-org') RETURNING id");
    otherOrgId = otherOrgRes.rows[0].id;
    const otherWsRes = await query("INSERT INTO workspaces (organization_id, name, slug) VALUES ($1, 'CD Other WS', 'cd-other-ws') RETURNING id", [otherOrgId]);
    otherWorkspaceId = otherWsRes.rows[0].id;
    const otherSrcRes = await query("INSERT INTO sources (workspace_id, type, name) VALUES ($1, 'instagram', 'Other IG') RETURNING id", [otherWorkspaceId]);
    const otherActorRes = await query(
      `INSERT INTO actors (source_id, external_id, platform_username) VALUES ($1, 'other_actor', 'other_actor') RETURNING id`,
      [otherSrcRes.rows[0].id]
    );
    const otherContentRes = await query(
      `INSERT INTO contents (source_id, actor_id, external_id, content_type) VALUES ($1, $2, 'other_post', 'post') RETURNING id`,
      [otherSrcRes.rows[0].id, otherActorRes.rows[0].id]
    );
    otherContentId = otherContentRes.rows[0].id;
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

  describe('GET .../contents/[contentId]', () => {
    it('returns 401 without a valid session', async () => {
      vi.spyOn(auth, 'getUserFromRequest').mockRejectedValueOnce(new Error('No token found'));
      const { response, body } = await callContent(workspaceId, content1Id);
      expect(response.status).toBe(401);
      expect(body.error).toBe('Unauthorized');
    });

    it('returns 403 for a workspace the user cannot access', async () => {
      vi.spyOn(auth, 'checkWorkspaceAuthorization').mockResolvedValueOnce(false);
      const { response, body } = await callContent(workspaceId, content1Id);
      expect(response.status).toBe(403);
      expect(body.error).toBe('Forbidden');
    });

    it('returns 404 for a nonexistent content id', async () => {
      const { response } = await callContent(workspaceId, '00000000-0000-0000-0000-000000000000');
      expect(response.status).toBe(404);
    });

    it('returns 404 for a content belonging to another workspace (cross-tenant)', async () => {
      const { response } = await callContent(workspaceId, otherContentId);
      expect(response.status).toBe(404);
    });

    it('returns the full content with author, source, and complete media gallery', async () => {
      const { response, body } = await callContent(workspaceId, content1Id);
      expect(response.status).toBe(200);
      expect(body.id).toBe(content1Id);
      expect(body.body).toBe('Full content body');
      expect(body.media_urls).toEqual(['https://img/1.jpg', 'https://img/2.jpg']);
      expect(body.author.platform_username).toBe('author1');
      expect(body.source.type).toBe('instagram');
    });

    it('reports sufficient history only when >=2 snapshots exist, never fabricating a trend otherwise', async () => {
      const { body } = await callContent(workspaceId, content1Id);
      expect(body.metrics_history.likes.hasSufficientHistory).toBe(true);
      expect(body.metrics_history.likes.points.length).toBe(3);
      expect(body.metrics_history.likes.points.map((p: any) => p.value)).toEqual([10, 30, 50]);
      expect(body.metrics_history.likes.current).toBe(50);

      expect(body.metrics_history.comments_count.hasSufficientHistory).toBe(false);
      expect(body.metrics_history.comments_count.points.length).toBe(1);

      expect(body.metrics_history.views.hasSufficientHistory).toBe(false);
      expect(body.metrics_history.views.points.length).toBe(0);
      expect(body.metrics_history.views.current).toBe(100);
    });

    it('handles content with no media and no metric history gracefully', async () => {
      const { response, body } = await callContent(workspaceId, content2Id);
      expect(response.status).toBe(200);
      expect(body.media_urls).toEqual([]);
      expect(body.metrics_history.likes.hasSufficientHistory).toBe(false);
      expect(body.metrics_history.likes.points).toEqual([]);
    });
  });

  describe('GET .../contents/[contentId]/interactions', () => {
    it('returns 404 for a content in another workspace', async () => {
      const { response } = await callInteractions(workspaceId, otherContentId);
      expect(response.status).toBe(404);
    });

    it('returns an empty list (not an error) for content with no interactions', async () => {
      const { response, body } = await callInteractions(workspaceId, content2Id);
      expect(response.status).toBe(200);
      expect(body.items).toEqual([]);
      expect(body.has_more).toBe(false);
    });

    it('sorts by recent and paginates via cursor without duplicating or skipping', async () => {
      const page1 = await callInteractions(workspaceId, content1Id, 'sort=recent&limit=2');
      expect(page1.body.items.map((i: any) => i.id)).toEqual([interactionDId, interactionCId]);
      expect(page1.body.has_more).toBe(true);

      const page2 = await callInteractions(workspaceId, content1Id, `sort=recent&limit=2&cursor=${encodeURIComponent(page1.body.next_cursor)}`);
      expect(page2.body.items.map((i: any) => i.id)).toEqual([interactionBId, interactionAId]);
      expect(page2.body.has_more).toBe(false);
      expect(page2.body.next_cursor).toBeNull();
    });

    it('sorts by top (most liked first)', async () => {
      const { body } = await callInteractions(workspaceId, content1Id, 'sort=top&limit=10');
      expect(body.items.map((i: any) => i.id)).toEqual([interactionDId, interactionAId, interactionBId, interactionCId]);
    });

    it('rejects a cursor that does not match the requested sort', async () => {
      const page1 = await callInteractions(workspaceId, content1Id, 'sort=recent&limit=1');
      const { response } = await callInteractions(workspaceId, content1Id, `sort=top&limit=1&cursor=${encodeURIComponent(page1.body.next_cursor)}`);
      expect(response.status).toBe(400);
    });

    it('resolves the author when actor_id is set, and falls back to author_username/external_id otherwise', async () => {
      const { body } = await callInteractions(workspaceId, content1Id, 'sort=top&limit=10');
      const resolved = body.items.find((i: any) => i.id === interactionAId);
      expect(resolved.author).toEqual(expect.objectContaining({ id: actor2Id, platform_username: 'commenter1' }));
      expect(resolved.author_username_fallback).toBeNull();

      const fallbackWithUsername = body.items.find((i: any) => i.id === interactionBId);
      expect(fallbackWithUsername.author).toBeNull();
      expect(fallbackWithUsername.author_username_fallback).toBe('anon_user');

      const fallbackWithExternalIdOnly = body.items.find((i: any) => i.id === interactionDId);
      expect(fallbackWithExternalIdOnly.author).toBeNull();
      expect(fallbackWithExternalIdOnly.author_username_fallback).toBe('ext_anon_2');
      expect(fallbackWithExternalIdOnly.body).toBeNull();
    });
  });
});
