/**
 * Domain-specific type definitions representing normalized digital presence
 * and interaction models. These types match our source-agnostic database schema.
 */

export interface NormalizedActor {
  source_id: string;
  external_id: string;
  platform_username: string | null;
  display_name: string | null;
  bio: string | null;
  avatar_url: string | null;
  profile_url: string | null;
  is_verified: boolean | null;
  current_followers: number | null;
  current_following: number | null;
  current_posts_count: number | null;
  platform_data: Record<string, any>;
}

export interface NormalizedContent {
  source_id: string;
  actor_id: string; // Foreign key resolved after resolving actor
  external_id: string;
  content_type: 'post' | 'reel' | 'story' | 'article' | 'unknown';
  url: string | null;
  body: string | null;
  hashtags: string[];
  mentions: string[];
  media_type: 'image' | 'video' | 'carousel' | 'text_only' | 'unknown';
  media_urls: string[];
  current_likes: number;
  current_comments_count: number;
  current_views: number | null;
  current_shares: number | null;
  platform_data: Record<string, any>;
  published_at: Date | null;
}

export interface NormalizedInteraction {
  source_id: string;
  content_id: string; // Foreign key resolved after resolving content
  actor_id: string | null; // Foreign key if author resolves to an actor, otherwise null
  external_id: string;
  interaction_type: 'comment' | 'reply' | 'share' | 'quote' | 'unknown';
  body: string | null;
  author_external_id: string | null;
  author_username: string | null;
  parent_interaction_id: string | null; // resolved for threaded interactions
  current_likes: number;
  platform_data: Record<string, any>;
  published_at: Date | null;
}
