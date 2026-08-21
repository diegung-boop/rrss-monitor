/**
 * Zod schemas for Instagram data as returned by Apify's Instagram Scraper.
 *
 * These schemas validate the RAW Apify response. They:
 * - Use .passthrough() to preserve unknown fields (Apify may add new ones)
 * - Mark most fields as optional (scraper may not always return everything)
 * - Never reject a payload because of extra fields
 *
 * These are NOT the domain model. Normalization happens in a separate step.
 */
import { z } from 'zod';

// =============================================================================
// Profile (from resultsType: 'details' or addParentData on posts)
// =============================================================================
export const ApifyInstagramProfileSchema = z.object({
  // Core identity
  id: z.string().optional(),
  username: z.string().optional(),
  fullName: z.string().optional(),
  biography: z.string().optional(),
  externalUrl: z.string().nullable().optional(),
  profilePicUrl: z.string().optional(),
  profilePicUrlHD: z.string().optional(),

  // Metrics
  followersCount: z.number().optional(),
  followsCount: z.number().optional(),
  postsCount: z.number().optional(),
  igtvVideoCount: z.number().optional(),

  // Status
  isVerified: z.boolean().optional(),
  isPrivate: z.boolean().optional(),
  isBusinessAccount: z.boolean().optional(),
  businessCategoryName: z.string().nullable().optional(),

  // Extended
  url: z.string().optional(),
}).passthrough();

export type ApifyInstagramProfile = z.infer<typeof ApifyInstagramProfileSchema>;

// =============================================================================
// Post (from resultsType: 'posts')
// =============================================================================
export const ApifyInstagramPostSchema = z.object({
  // Identity
  id: z.string().optional(),
  shortCode: z.string().optional(),
  url: z.string().optional(),

  // Content
  caption: z.string().nullable().optional(),
  type: z.string().optional(),  // 'Image', 'Video', 'Sidecar' (carousel)
  displayUrl: z.string().optional(),
  videoUrl: z.string().nullable().optional(),

  // Media (carousel / sidecar)
  images: z.array(z.string()).optional(),
  videoViewCount: z.number().optional(),
  videoDuration: z.number().optional(),

  // Metrics
  likesCount: z.number().optional(),
  commentsCount: z.number().optional(),

  // Timestamp
  timestamp: z.string().optional(),  // ISO 8601

  // Owner info (when addParentData is true, or inline)
  ownerUsername: z.string().optional(),
  ownerFullName: z.string().optional(),
  ownerId: z.string().optional(),

  // Extracted from caption
  hashtags: z.array(z.string()).optional(),
  mentions: z.array(z.string()).optional(),

  // Location
  locationName: z.string().nullable().optional(),
  locationId: z.string().nullable().optional(),
}).passthrough();

export type ApifyInstagramPost = z.infer<typeof ApifyInstagramPostSchema>;

// =============================================================================
// Comment (from resultsType: 'comments')
// =============================================================================
export const ApifyInstagramCommentSchema = z.object({
  // Identity
  id: z.string().optional(),
  text: z.string().optional(),
  timestamp: z.string().optional(),

  // Metrics
  likesCount: z.number().optional(),

  // Author
  ownerUsername: z.string().optional(),
  ownerProfilePicUrl: z.string().optional(),
  ownerId: z.string().optional(),

  // Thread
  repliesCount: z.number().optional(),

  // Parent reference
  postId: z.string().optional(),
  postUrl: z.string().optional(),
}).passthrough();

export type ApifyInstagramComment = z.infer<typeof ApifyInstagramCommentSchema>;

// =============================================================================
// Discriminated schema: identify what type of item we received
// =============================================================================

/**
 * Attempt to detect the content type from a raw Apify item.
 * Apify doesn't include a "type" field consistently, so we use heuristics.
 */
export function detectApifyItemType(item: Record<string, unknown>): 'profile' | 'post' | 'comment' | 'unknown' {
  // Comments have 'text' + 'ownerUsername' but no 'caption' or 'shortCode'
  if ('text' in item && 'ownerUsername' in item && !('shortCode' in item) && !('biography' in item)) {
    return 'comment';
  }

  // Profiles have 'biography' or 'followersCount'
  if ('biography' in item || ('followersCount' in item && !('shortCode' in item))) {
    return 'profile';
  }

  // Posts have 'shortCode' or 'caption'
  if ('shortCode' in item || 'caption' in item) {
    return 'post';
  }

  return 'unknown';
}

/**
 * Validate a raw Apify item against the appropriate schema based on detected type.
 */
export function validateApifyItem(item: unknown) {
  if (typeof item !== 'object' || item === null) {
    return { success: false as const, type: 'unknown' as const, error: 'Item is not an object' };
  }

  const record = item as Record<string, unknown>;
  const type = detectApifyItemType(record);

  switch (type) {
    case 'profile': {
      const result = ApifyInstagramProfileSchema.safeParse(item);
      return result.success
        ? { success: true as const, type: 'profile' as const, data: result.data }
        : { success: false as const, type: 'profile' as const, error: result.error.message };
    }
    case 'post': {
      const result = ApifyInstagramPostSchema.safeParse(item);
      return result.success
        ? { success: true as const, type: 'post' as const, data: result.data }
        : { success: false as const, type: 'post' as const, error: result.error.message };
    }
    case 'comment': {
      const result = ApifyInstagramCommentSchema.safeParse(item);
      return result.success
        ? { success: true as const, type: 'comment' as const, data: result.data }
        : { success: false as const, type: 'comment' as const, error: result.error.message };
    }
    default:
      return { success: false as const, type: 'unknown' as const, error: 'Could not detect item type' };
  }
}
