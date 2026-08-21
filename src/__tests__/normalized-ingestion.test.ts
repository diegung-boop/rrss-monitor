import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { query } from '../lib/db.js';
import { ActorRepository } from '../repositories/actor.repository.js';
import { ContentRepository } from '../repositories/content.repository.js';
import { InteractionRepository } from '../repositories/interaction.repository.js';
import { NormalizedIngestionService } from '../services/normalized-ingestion.service.js';

describe('Normalized Ingestion and Upsert Integration', () => {
  vi.setConfig({ testTimeout: 15000 });
  let orgId: string;
  let workspaceId: string;
  let sourceId: string;
  let jobId: string;

  const actorRepo = new ActorRepository();
  const contentRepo = new ContentRepository();
  const interactionRepo = new InteractionRepository();
  const service = new NormalizedIngestionService(actorRepo, contentRepo, interactionRepo);

  beforeAll(async () => {
    // Setup clean test tenant
    const orgRes = await query(
      "INSERT INTO organizations (name, slug) VALUES ('Test Org Ingestion', 'test-org-ingestion') RETURNING id"
    );
    orgId = orgRes.rows[0].id;

    const wsRes = await query(
      "INSERT INTO workspaces (organization_id, name, slug) VALUES ($1, 'Test Workspace Ingestion', 'test-ws-ingestion') RETURNING id",
      [orgId]
    );
    workspaceId = wsRes.rows[0].id;

    const sourceRes = await query(
      "INSERT INTO sources (workspace_id, type, name) VALUES ($1, 'instagram', 'Instagram Ingestion Source') RETURNING id",
      [workspaceId]
    );
    sourceId = sourceRes.rows[0].id;

    const jobRes = await query(
      "INSERT INTO collection_jobs (workspace_id, source_id, job_type, status) VALUES ($1, $2, 'posts', 'pending') RETURNING id",
      [workspaceId, sourceId]
    );
    jobId = jobRes.rows[0].id;
  });

  afterAll(async () => {
    // Cleanup
    if (orgId) {
      await query('DELETE FROM organizations WHERE id = $1', [orgId]);
    }
  });

  it('should resolve actor references, create new entries, and handle multiple ingestions of the same items idempotently', async () => {
    // Post with owner info
    const rawPostPayload = {
      id: 'ig_post_999',
      shortCode: 'C_post999',
      url: 'https://instagram.com/p/C_post999/',
      caption: 'Testing references #demo',
      type: 'Image',
      displayUrl: 'https://media.com/img.jpg',
      likesCount: 150,
      commentsCount: 5,
      timestamp: '2026-08-20T19:30:00.000Z',
      ownerId: 'ig_user_777',
      ownerUsername: 'photographer_alex',
      ownerFullName: 'Alex Smith',
    };

    // Comment
    const rawCommentPayload = {
      id: 'ig_comment_888',
      text: 'Stunning!',
      timestamp: '2026-08-20T19:35:00.000Z',
      likesCount: 2,
      ownerId: 'ig_user_666',
      ownerUsername: 'commenter_alice',
      ownerProfilePicUrl: 'https://media.com/alice.jpg',
      postId: 'ig_post_999',
    };

    const payloads = [
      { contentType: 'post', payload: rawPostPayload },
      { contentType: 'comment', payload: rawCommentPayload },
    ];

    // Ingest the payloads
    const result1 = await service.ingestJobPayloads(jobId, sourceId, payloads);
    expect(result1.contentsProcessed).toBe(1);
    expect(result1.interactionsProcessed).toBe(1);

    // Verify database counts
    const actorsCount1 = await query('SELECT count(*)::int FROM actors WHERE source_id = $1', [sourceId]);
    const contentsCount1 = await query('SELECT count(*)::int FROM contents WHERE source_id = $1', [sourceId]);
    const interactionsCount1 = await query('SELECT count(*)::int FROM interactions WHERE source_id = $1', [sourceId]);

    // 2 actors should be created: 'ig_user_777' (post owner) and 'ig_user_666' (comment author)
    expect(actorsCount1.rows[0].count).toBe(2);
    expect(contentsCount1.rows[0].count).toBe(1);
    expect(interactionsCount1.rows[0].count).toBe(1);

    // Verify resolved keys (actor_id in post, content_id & actor_id in comment)
    const postRecord = await contentRepo.findByExternalId(sourceId, 'ig_post_999');
    expect(postRecord).not.toBeNull();
    const actorRecord = await actorRepo.findByExternalId(sourceId, 'ig_user_777');
    expect(actorRecord).not.toBeNull();
    expect(postRecord!.actor_id).toBe(actorRecord!.id);

    const commentRecord = await interactionRepo.findByExternalId(sourceId, 'ig_comment_888');
    expect(commentRecord).not.toBeNull();
    expect(commentRecord!.content_id).toBe(postRecord!.id);
    const authorRecord = await actorRepo.findByExternalId(sourceId, 'ig_user_666');
    expect(commentRecord!.actor_id).toBe(authorRecord!.id);

    // Run again with identical items to verify IDEMPOTENCY
    const result2 = await service.ingestJobPayloads(jobId, sourceId, payloads);
    expect(result2.contentsProcessed).toBe(1);
    expect(result2.interactionsProcessed).toBe(1);

    const actorsCount2 = await query('SELECT count(*)::int FROM actors WHERE source_id = $1', [sourceId]);
    const contentsCount2 = await query('SELECT count(*)::int FROM contents WHERE source_id = $1', [sourceId]);
    const interactionsCount2 = await query('SELECT count(*)::int FROM interactions WHERE source_id = $1', [sourceId]);

    // Counts must not have increased
    expect(actorsCount2.rows[0].count).toBe(2);
    expect(contentsCount2.rows[0].count).toBe(1);
    expect(interactionsCount2.rows[0].count).toBe(1);
  });

  it('should update existing records and preserve existing data when updated with null fields (COALESCE)', async () => {
    // 1. Ingest a detailed profile
    const rawProfile = {
      id: 'ig_user_777', // Existing actor from previous test
      username: 'photographer_alex',
      fullName: 'Alex Smith (Updated)',
      biography: 'Professional Photographer 📸',
      followersCount: 50000,
      followsCount: 300,
      postsCount: 120,
      isVerified: true,
    };

    const result1 = await service.ingestJobPayloads(jobId, sourceId, [
      { contentType: 'profile', payload: rawProfile }
    ]);
    expect(result1.actorsProcessed).toBe(1);

    // Verify actor is updated with biography and metrics
    const actorAfterProfile = await actorRepo.findByExternalId(sourceId, 'ig_user_777');
    expect(actorAfterProfile!.display_name).toBe('Alex Smith (Updated)');
    expect(actorAfterProfile!.bio).toBe('Professional Photographer 📸');
    expect(actorAfterProfile!.current_followers).toBe(50000);
    expect(actorAfterProfile!.is_verified).toBe(true);

    // Capture first_collected_at and last_collected_at
    const firstCollected = actorAfterProfile!.first_collected_at;
    const lastCollected = actorAfterProfile!.last_collected_at;

    // Wait a brief moment to make sure timestamp changes
    await new Promise(r => setTimeout(r, 100));

    // 2. Ingest a post that only has minimal owner details (biography and followers are missing/null in minimal payload)
    const rawPostPayload = {
      id: 'ig_post_888',
      shortCode: 'C_post888',
      url: 'https://instagram.com/p/C_post888/',
      likesCount: 10,
      ownerId: 'ig_user_777',
      ownerUsername: 'photographer_alex',
      ownerFullName: 'Alex Smith (New Name)', // updates display name
    };

    const result2 = await service.ingestJobPayloads(jobId, sourceId, [
      { contentType: 'post', payload: rawPostPayload }
    ]);
    expect(result2.contentsProcessed).toBe(1);

    // Verify actor values
    const actorAfterPost = await actorRepo.findByExternalId(sourceId, 'ig_user_777');

    // Display name should update
    expect(actorAfterPost!.display_name).toBe('Alex Smith (New Name)');

    // Biography and followers (which were null in minimal actor) MUST BE PRESERVED (not overwritten by null)
    expect(actorAfterPost!.bio).toBe('Professional Photographer 📸');
    expect(actorAfterPost!.current_followers).toBe(50000);
    expect(actorAfterPost!.is_verified).toBe(true);

    // Timestamps: first_collected_at remains unchanged, last_collected_at increases
    expect(actorAfterPost!.first_collected_at.getTime()).toBe(firstCollected.getTime());
    expect(actorAfterPost!.last_collected_at.getTime()).toBeGreaterThan(lastCollected.getTime());
  });
});
