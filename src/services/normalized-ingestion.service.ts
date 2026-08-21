import { ActorRepository, ActorRecord } from '../repositories/actor.repository';
import { ContentRepository, ContentRecord } from '../repositories/content.repository';
import { InteractionRepository, InteractionRecord } from '../repositories/interaction.repository';
import { MetricSnapshotRepository } from '../repositories/metric-snapshot.repository';
import {
  normalizeInstagramProfile,
  normalizeInstagramPost,
  normalizeInstagramComment,
} from '../connectors/instagram/normalizer';
import { detectApifyItemType } from '../connectors/instagram/schemas';
import { NormalizedActor } from '../domain/types';
import { logger } from '../lib/logger';

export interface NormalizedIngestionResult {
  jobId: string;
  sourceId: string;
  actorsProcessed: number;
  contentsProcessed: number;
  interactionsProcessed: number;
}

export class NormalizedIngestionService {
  private actorRepo: ActorRepository;
  private contentRepo: ContentRepository;
  private interactionRepo: InteractionRepository;
  private metricRepo: MetricSnapshotRepository;

  constructor(
    actorRepo = new ActorRepository(),
    contentRepo = new ContentRepository(),
    interactionRepo = new InteractionRepository(),
    metricRepo = new MetricSnapshotRepository()
  ) {
    this.actorRepo = actorRepo;
    this.contentRepo = contentRepo;
    this.interactionRepo = interactionRepo;
    this.metricRepo = metricRepo;
  }

  /**
   * Ingest and normalize raw payloads from raw_payloads table for a given job.
   */
  async ingestJobPayloads(
    jobId: string,
    sourceId: string,
    rawPayloads: { contentType: string; payload: any }[]
  ): Promise<NormalizedIngestionResult> {
    logger.info('normalized_ingestion.start', { jobId, sourceId, payloadCount: rawPayloads.length });

    let actorsProcessed = 0;
    let contentsProcessed = 0;
    let interactionsProcessed = 0;

    // Group raw payloads by type
    const profileRaws = rawPayloads.filter(r => r.contentType === 'profile');
    const postRaws = rawPayloads.filter(r => r.contentType === 'post');
    const commentRaws = rawPayloads.filter(r => r.contentType === 'comment');

    // 1. Process profiles first so that their UUIDs are available
    for (const raw of profileRaws) {
      try {
        const normalized = normalizeInstagramProfile(raw.payload, sourceId);
        const dbActor = await this.actorRepo.upsert(normalized);
        actorsProcessed++;

        // Record metric snapshots
        await this.metricRepo.recordChange({
          sourceId,
          entityType: 'actor',
          entityId: dbActor.id,
          metricName: 'followers',
          value: dbActor.current_followers,
          collectionJobId: jobId,
        });
        await this.metricRepo.recordChange({
          sourceId,
          entityType: 'actor',
          entityId: dbActor.id,
          metricName: 'following',
          value: dbActor.current_following,
          collectionJobId: jobId,
        });
        await this.metricRepo.recordChange({
          sourceId,
          entityType: 'actor',
          entityId: dbActor.id,
          metricName: 'posts_count',
          value: dbActor.current_posts_count,
          collectionJobId: jobId,
        });
      } catch (err: any) {
        logger.error('normalized_ingestion.profile.failed', { jobId, error: err.message, payload: raw.payload });
      }
    }

    // 2. Process posts
    for (const raw of postRaws) {
      try {
        // Resolve or create a minimal actor for the post owner first
        const ownerExternalId = raw.payload.ownerId || raw.payload.ownerUsername;
        if (!ownerExternalId) {
          throw new Error('Post raw payload missing owner identifier');
        }

        const minimalActor: NormalizedActor = {
          source_id: sourceId,
          external_id: ownerExternalId,
          platform_username: raw.payload.ownerUsername || null,
          display_name: raw.payload.ownerFullName || null,
          bio: null,
          avatar_url: null,
          profile_url: null,
          is_verified: null,
          current_followers: null,
          current_following: null,
          current_posts_count: null,
          platform_data: {},
        };

        const dbActor = await this.actorRepo.upsert(minimalActor);

        // Normalize post with the resolved actor UUID
        const normalizedPost = normalizeInstagramPost(raw.payload, sourceId, dbActor.id);
        const dbContent = await this.contentRepo.upsert(normalizedPost);
        contentsProcessed++;

        // Record metric snapshots
        await this.metricRepo.recordChange({
          sourceId,
          entityType: 'content',
          entityId: dbContent.id,
          metricName: 'likes',
          value: dbContent.current_likes,
          collectionJobId: jobId,
        });
        await this.metricRepo.recordChange({
          sourceId,
          entityType: 'content',
          entityId: dbContent.id,
          metricName: 'comments_count',
          value: dbContent.current_comments_count,
          collectionJobId: jobId,
        });
        await this.metricRepo.recordChange({
          sourceId,
          entityType: 'content',
          entityId: dbContent.id,
          metricName: 'views',
          value: dbContent.current_views,
          collectionJobId: jobId,
        });
      } catch (err: any) {
        logger.error('normalized_ingestion.post.failed', { jobId, error: err.message, payload: raw.payload });
      }
    }

    // 3. Process comments (interactions)
    for (const raw of commentRaws) {
      try {
        const postExternalId = raw.payload.postId;
        if (!postExternalId) {
          throw new Error('Comment raw payload missing postId');
        }

        // Find the parent content UUID
        const dbContent = await this.contentRepo.findByExternalId(sourceId, postExternalId);
        if (!dbContent) {
          logger.warn('normalized_ingestion.comment.orphaned', {
            jobId,
            commentId: raw.payload.id,
            postId: postExternalId,
            reason: 'Parent post not found in contents table',
          });
          continue;
        }

        // Resolve or create a minimal actor for the comment author if author username/id exists
        let authorActorId: string | null = null;
        const authorExternalId = raw.payload.ownerId || raw.payload.ownerUsername;
        if (authorExternalId) {
          const minimalAuthor: NormalizedActor = {
            source_id: sourceId,
            external_id: authorExternalId,
            platform_username: raw.payload.ownerUsername || null,
            display_name: null,
            bio: null,
            avatar_url: raw.payload.ownerProfilePicUrl || null,
            profile_url: null,
            is_verified: null,
            current_followers: null,
            current_following: null,
            current_posts_count: null,
            platform_data: {},
          };
          const dbAuthor = await this.actorRepo.upsert(minimalAuthor);
          authorActorId = dbAuthor.id;
        }

        // Normalize comment
        const normalizedComment = normalizeInstagramComment(raw.payload, sourceId, dbContent.id, authorActorId);
        const dbInteraction = await this.interactionRepo.upsert(normalizedComment);
        interactionsProcessed++;

        // Record metric snapshots
        await this.metricRepo.recordChange({
          sourceId,
          entityType: 'interaction',
          entityId: dbInteraction.id,
          metricName: 'likes',
          value: dbInteraction.current_likes,
          collectionJobId: jobId,
        });
      } catch (err: any) {
        logger.error('normalized_ingestion.comment.failed', { jobId, error: err.message, payload: raw.payload });
      }
    }

    logger.info('normalized_ingestion.complete', {
      jobId,
      sourceId,
      actorsProcessed,
      contentsProcessed,
      interactionsProcessed,
    });

    return {
      jobId,
      sourceId,
      actorsProcessed,
      contentsProcessed,
      interactionsProcessed,
    };
  }
}
