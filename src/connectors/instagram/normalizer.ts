import type { NormalizedActor, NormalizedContent, NormalizedInteraction } from '../../domain/types';
import type { ApifyInstagramProfile, ApifyInstagramPost, ApifyInstagramComment } from './schemas';

/**
 * Normalizer for Instagram specific Apify raw JSON to generic source-agnostic Domain.
 */

/**
 * Normalize an Instagram Profile (Actor)
 */
export function normalizeInstagramProfile(
  raw: ApifyInstagramProfile,
  sourceId: string
): NormalizedActor {
  const externalId = raw.id || raw.username;
  if (!externalId) {
    throw new Error('Cannot normalize profile: missing id and username');
  }

  const username = raw.username || null;
  const profileUrl = raw.url || (username ? `https://www.instagram.com/${username}/` : null);
  const avatarUrl = raw.profilePicUrlHD || raw.profilePicUrl || null;

  return {
    source_id: sourceId,
    external_id: externalId,
    platform_username: username,
    display_name: raw.fullName || null,
    bio: raw.biography || null,
    avatar_url: avatarUrl,
    profile_url: profileUrl,
    is_verified: typeof raw.isVerified === 'boolean' ? raw.isVerified : null,
    current_followers: typeof raw.followersCount === 'number' ? raw.followersCount : null,
    current_following: typeof raw.followsCount === 'number' ? raw.followsCount : null,
    current_posts_count: typeof raw.postsCount === 'number' ? raw.postsCount : null,
    platform_data: {
      isPrivate: raw.isPrivate || false,
      isBusinessAccount: raw.isBusinessAccount || false,
      businessCategoryName: raw.businessCategoryName || null,
      externalUrl: raw.externalUrl || null,
    },
  };
}

/**
 * Normalize an Instagram Post (Content)
 */
export function normalizeInstagramPost(
  raw: ApifyInstagramPost,
  sourceId: string,
  actorId: string
): NormalizedContent {
  const externalId = raw.id || raw.shortCode;
  if (!externalId) {
    throw new Error('Cannot normalize post: missing id and shortCode');
  }

  // Determine media type
  let mediaType: 'image' | 'video' | 'carousel' | 'text_only' | 'unknown' = 'unknown';
  const rawType = raw.type?.toLowerCase();
  if (rawType === 'image') {
    mediaType = 'image';
  } else if (rawType === 'video') {
    mediaType = 'video';
  } else if (rawType === 'sidecar' || rawType === 'carousel') {
    mediaType = 'carousel';
  }

  // Gather media URLs
  const mediaUrls: string[] = [];
  if (raw.displayUrl) mediaUrls.push(raw.displayUrl);
  if (raw.videoUrl) mediaUrls.push(raw.videoUrl);
  if (Array.isArray(raw.images)) {
    raw.images.forEach(img => {
      if (img && !mediaUrls.includes(img)) {
        mediaUrls.push(img);
      }
    });
  }

  // Determine content type (post or reel)
  let contentType: 'post' | 'reel' | 'story' | 'article' | 'unknown' = 'post';
  if (raw.url?.includes('/reel/') || (mediaType === 'video' && raw.videoDuration && raw.videoDuration <= 90)) {
    contentType = 'reel';
  }

  // Parse hashtags & mentions
  const hashtags = Array.isArray(raw.hashtags) 
    ? raw.hashtags.filter(Boolean) 
    : extractPattern(raw.caption, /#(\w+)/g);

  const mentions = Array.isArray(raw.mentions) 
    ? raw.mentions.filter(Boolean) 
    : extractPattern(raw.caption, /@(\w+)/g);

  // Parse date
  const publishedAt = raw.timestamp ? new Date(raw.timestamp) : null;

  return {
    source_id: sourceId,
    actor_id: actorId,
    external_id: externalId,
    content_type: contentType,
    url: raw.url || (raw.shortCode ? `https://www.instagram.com/p/${raw.shortCode}/` : null),
    body: raw.caption || null,
    hashtags,
    mentions,
    media_type: mediaType,
    media_urls: mediaUrls,
    current_likes: typeof raw.likesCount === 'number' ? raw.likesCount : 0,
    current_comments_count: typeof raw.commentsCount === 'number' ? raw.commentsCount : 0,
    current_views: typeof raw.videoViewCount === 'number' ? raw.videoViewCount : null,
    current_shares: null, // Instagram post shares aren't publicly exposed in standard scraped feeds
    platform_data: {
      shortCode: raw.shortCode || null,
      locationName: raw.locationName || null,
      locationId: raw.locationId || null,
      ownerId: raw.ownerId || null,
      ownerUsername: raw.ownerUsername || null,
    },
    published_at: publishedAt && !isNaN(publishedAt.getTime()) ? publishedAt : null,
  };
}

/**
 * Normalize an Instagram Comment (Interaction)
 */
export function normalizeInstagramComment(
  raw: ApifyInstagramComment,
  sourceId: string,
  contentId: string,
  actorId: string | null = null
): NormalizedInteraction {
  if (!raw.id) {
    throw new Error('Cannot normalize comment: missing id');
  }

  const publishedAt = raw.timestamp ? new Date(raw.timestamp) : null;

  // Instagram comments can be threaded. If a reply structure isn't explicit in parent_interaction_id,
  // we default to 'comment' type. The interaction type will be 'comment' or 'reply'.
  const hasParent = false; // Resolved in higher-level service when building threads

  return {
    source_id: sourceId,
    content_id: contentId,
    actor_id: actorId,
    external_id: raw.id,
    interaction_type: hasParent ? 'reply' : 'comment',
    body: raw.text || null,
    author_external_id: raw.ownerId || null,
    author_username: raw.ownerUsername || null,
    parent_interaction_id: null, // Can be mapped later if parent relationships are resolved
    current_likes: typeof raw.likesCount === 'number' ? raw.likesCount : 0,
    platform_data: {
      repliesCount: raw.repliesCount || 0,
      postId: raw.postId || null,
      postUrl: raw.postUrl || null,
    },
    published_at: publishedAt && !isNaN(publishedAt.getTime()) ? publishedAt : null,
  };
}

/**
 * Helper to regex extract hashtags or mentions from text if arrays are missing.
 */
function extractPattern(text: string | null | undefined, regex: RegExp): string[] {
  if (!text) return [];
  const matches: string[] = [];
  let match;
  // Reset regex index to prevent state leak
  regex.lastIndex = 0;
  while ((match = regex.exec(text)) !== null) {
    if (match[1]) {
      matches.push(match[1]);
    }
  }
  return matches;
}
