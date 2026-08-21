import { ActorRepository } from '../repositories/actor.repository';
import { ContentRepository } from '../repositories/content.repository';
import { InteractionRepository } from '../repositories/interaction.repository';
import {
  MetricSnapshotRepository,
  type MetricSnapshotInput,
} from '../repositories/metric-snapshot.repository';
import {
  normalizeInstagramProfile,
  normalizeInstagramPost,
  normalizeInstagramComment,
} from '../connectors/instagram/normalizer';
import type { NormalizedActor } from '../domain/types';
import {
  DurableProcessingError,
  normalizeProcessingError,
  type RawContentType,
} from '../domain/raw-processing';
import { logger } from '../lib/logger';

export interface NormalizedRawPayload {
  contentType: RawContentType | string;
  payload: Record<string, any>;
}

export interface NormalizedItemResult {
  actorsProcessed: number;
  contentsProcessed: number;
  interactionsProcessed: number;
  snapshotsProcessed: number;
}

export interface NormalizedIngestionFailure {
  index: number;
  contentType: string;
  code: string;
  stage: string;
  retryable: boolean;
  error: string;
}

export interface NormalizedIngestionResult extends NormalizedItemResult {
  jobId: string;
  sourceId: string;
  failures: NormalizedIngestionFailure[];
}

const EMPTY_ITEM_RESULT: NormalizedItemResult = {
  actorsProcessed: 0,
  contentsProcessed: 0,
  interactionsProcessed: 0,
  snapshotsProcessed: 0,
};

export class NormalizedIngestionService {
  constructor(
    private readonly actorRepo = new ActorRepository(),
    private readonly contentRepo = new ContentRepository(),
    private readonly interactionRepo = new InteractionRepository(),
    private readonly metricRepo = new MetricSnapshotRepository()
  ) {}

  /**
   * Process one persisted RAW item. Failures are deliberately thrown so the
   * caller can persist them on raw_payloads and choose retry/partial semantics.
   */
  async ingestRawPayload(
    jobId: string,
    sourceId: string,
    raw: NormalizedRawPayload
  ): Promise<NormalizedItemResult> {
    if (raw.contentType === 'profile') {
      return this.ingestProfile(jobId, sourceId, raw.payload);
    }
    if (raw.contentType === 'post') {
      return this.ingestPost(jobId, sourceId, raw.payload);
    }
    if (raw.contentType === 'comment') {
      return this.ingestComment(jobId, sourceId, raw.payload);
    }
    throw new DurableProcessingError(
      `Unsupported RAW content type: ${raw.contentType}`,
      'unsupported_content_type',
      'normalization',
      false
    );
  }

  /** Backward-compatible batch facade; unlike the legacy path, errors surface. */
  async ingestJobPayloads(
    jobId: string,
    sourceId: string,
    rawPayloads: NormalizedRawPayload[]
  ): Promise<NormalizedIngestionResult> {
    logger.info('normalized_ingestion.start', { jobId, sourceId, payloadCount: rawPayloads.length });
    const result: NormalizedIngestionResult = {
      jobId,
      sourceId,
      ...EMPTY_ITEM_RESULT,
      failures: [],
    };
    const ordered = rawPayloads
      .map((raw, index) => ({ raw, index }))
      .sort((left, right) => this.typeOrder(left.raw.contentType) - this.typeOrder(right.raw.contentType));

    for (const { raw, index } of ordered) {
      try {
        const item = await this.ingestRawPayload(jobId, sourceId, raw);
        result.actorsProcessed += item.actorsProcessed;
        result.contentsProcessed += item.contentsProcessed;
        result.interactionsProcessed += item.interactionsProcessed;
        result.snapshotsProcessed += item.snapshotsProcessed;
      } catch (error) {
        const failure = normalizeProcessingError(error, 'normalization');
        result.failures.push({
          index,
          contentType: raw.contentType,
          code: failure.code,
          stage: failure.stage,
          retryable: failure.retryable,
          error: failure.message,
        });
        logger.error('normalized_ingestion.item.failed', {
          jobId,
          sourceId,
          contentType: raw.contentType,
          code: failure.code,
          stage: failure.stage,
          retryable: failure.retryable,
          error: failure.message,
        });
      }
    }

    logger.info('normalized_ingestion.complete', {
      jobId,
      sourceId,
      actorsProcessed: result.actorsProcessed,
      contentsProcessed: result.contentsProcessed,
      interactionsProcessed: result.interactionsProcessed,
      snapshotsProcessed: result.snapshotsProcessed,
      failedItems: result.failures.length,
    });
    return result;
  }

  private async ingestProfile(
    jobId: string,
    sourceId: string,
    payload: Record<string, any>
  ): Promise<NormalizedItemResult> {
    let normalized;
    try {
      normalized = normalizeInstagramProfile(payload, sourceId);
    } catch (error) {
      throw new DurableProcessingError(
        error instanceof Error ? error.message : 'Invalid profile payload',
        'invalid_profile_payload',
        'normalization',
        false,
        { cause: error }
      );
    }

    let actor;
    try {
      actor = await this.actorRepo.upsert(normalized);
    } catch (error) {
      throw new DurableProcessingError(
        error instanceof Error ? error.message : 'Failed to persist profile',
        'actor_persistence_failed',
        'normalization_persistence',
        true,
        { cause: error }
      );
    }

    const snapshots = await this.recordSnapshots([
      this.snapshot(sourceId, 'actor', actor.id, 'followers', actor.current_followers, jobId),
      this.snapshot(sourceId, 'actor', actor.id, 'following', actor.current_following, jobId),
      this.snapshot(sourceId, 'actor', actor.id, 'posts_count', actor.current_posts_count, jobId),
    ]);
    return { ...EMPTY_ITEM_RESULT, actorsProcessed: 1, snapshotsProcessed: snapshots };
  }

  private async ingestPost(
    jobId: string,
    sourceId: string,
    payload: Record<string, any>
  ): Promise<NormalizedItemResult> {
    const ownerExternalId = payload.ownerId || payload.ownerUsername;
    if (!ownerExternalId) {
      throw new DurableProcessingError(
        'Post RAW payload is missing an owner identifier',
        'post_owner_missing',
        'normalization',
        false
      );
    }

    const minimalActor: NormalizedActor = {
      source_id: sourceId,
      external_id: ownerExternalId,
      platform_username: payload.ownerUsername || null,
      display_name: payload.ownerFullName || null,
      bio: null,
      avatar_url: null,
      profile_url: null,
      is_verified: null,
      current_followers: null,
      current_following: null,
      current_posts_count: null,
      platform_data: {},
    };

    let content;
    try {
      const actor = await this.actorRepo.upsert(minimalActor);
      const normalized = normalizeInstagramPost(payload, sourceId, actor.id);
      content = await this.contentRepo.upsert(normalized);
    } catch (error) {
      throw this.persistenceOrPayloadError(error, 'post');
    }

    const snapshots = await this.recordSnapshots([
      this.snapshot(sourceId, 'content', content.id, 'likes', content.current_likes, jobId),
      this.snapshot(sourceId, 'content', content.id, 'comments_count', content.current_comments_count, jobId),
      this.snapshot(sourceId, 'content', content.id, 'views', content.current_views, jobId),
    ]);
    return { ...EMPTY_ITEM_RESULT, contentsProcessed: 1, snapshotsProcessed: snapshots };
  }

  private async ingestComment(
    jobId: string,
    sourceId: string,
    payload: Record<string, any>
  ): Promise<NormalizedItemResult> {
    const postExternalId = payload.postId;
    if (!postExternalId) {
      throw new DurableProcessingError(
        'Comment RAW payload is missing postId',
        'comment_post_missing',
        'normalization',
        false
      );
    }

    let content;
    try {
      content = await this.contentRepo.findByExternalId(sourceId, postExternalId);
    } catch (error) {
      throw this.persistenceOrPayloadError(error, 'comment_parent');
    }
    if (!content) {
      throw new DurableProcessingError(
        `Parent post ${postExternalId} was not found`,
        'comment_parent_not_found',
        'normalization_persistence',
        true
      );
    }

    let authorActorId: string | null = null;
    const authorExternalId = payload.ownerId || payload.ownerUsername;
    try {
      if (authorExternalId) {
        const author = await this.actorRepo.upsert({
          source_id: sourceId,
          external_id: authorExternalId,
          platform_username: payload.ownerUsername || null,
          display_name: null,
          bio: null,
          avatar_url: payload.ownerProfilePicUrl || null,
          profile_url: null,
          is_verified: null,
          current_followers: null,
          current_following: null,
          current_posts_count: null,
          platform_data: {},
        });
        authorActorId = author.id;
      }
      const normalized = normalizeInstagramComment(payload, sourceId, content.id, authorActorId);
      const interaction = await this.interactionRepo.upsert(normalized);
      const snapshots = await this.recordSnapshots([
        this.snapshot(sourceId, 'interaction', interaction.id, 'likes', interaction.current_likes, jobId),
      ]);
      return { ...EMPTY_ITEM_RESULT, interactionsProcessed: 1, snapshotsProcessed: snapshots };
    } catch (error) {
      if (error instanceof DurableProcessingError) throw error;
      throw this.persistenceOrPayloadError(error, 'comment');
    }
  }

  private async recordSnapshots(inputs: MetricSnapshotInput[]): Promise<number> {
    let processed = 0;
    for (const input of inputs) {
      const result = await this.metricRepo.recordChange(input);
      if (result.status === 'failed') {
        throw new DurableProcessingError(
          result.error || `Failed to record ${input.metricName} snapshot`,
          'metric_snapshot_failed',
          'metric_snapshots',
          true
        );
      }
      if (result.status === 'inserted') processed += 1;
    }
    return processed;
  }

  private snapshot(
    sourceId: string,
    entityType: MetricSnapshotInput['entityType'],
    entityId: string,
    metricName: MetricSnapshotInput['metricName'],
    value: number | null,
    collectionJobId: string
  ): MetricSnapshotInput {
    return { sourceId, entityType, entityId, metricName, value, collectionJobId };
  }

  private persistenceOrPayloadError(error: unknown, type: string): DurableProcessingError {
    const message = error instanceof Error ? error.message : String(error);
    const validation = error instanceof Error && (
      error.name === 'ZodError'
      || message.toLowerCase().includes('invalid')
      || message.toLowerCase().includes('missing')
    );
    return new DurableProcessingError(
      message,
      validation ? `invalid_${type}_payload` : `${type}_persistence_failed`,
      validation ? 'normalization' : 'normalization_persistence',
      !validation,
      { cause: error }
    );
  }

  private typeOrder(contentType: string): number {
    return contentType === 'profile' ? 1 : contentType === 'post' ? 2 : contentType === 'comment' ? 3 : 4;
  }
}
