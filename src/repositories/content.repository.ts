import { query } from '../lib/db';
import { NormalizedContent } from '../domain/types';

export interface ContentRecord extends Omit<NormalizedContent, 'published_at'> {
  id: string;
  published_at: Date | null;
  first_collected_at: Date;
  last_collected_at: Date;
  created_at: Date;
  updated_at: Date;
}

export class ContentRepository {
  /**
   * Upsert a normalized content item.
   * On Conflict:
   * - Keeps first_collected_at unchanged.
   * - Updates last_collected_at to now().
   * - Uses COALESCE to prevent overwriting existing static values with null.
   * - Updates dynamic metric fields to new values.
   */
  async upsert(content: NormalizedContent): Promise<ContentRecord> {
    const sql = `
      INSERT INTO contents (
        source_id,
        actor_id,
        external_id,
        content_type,
        url,
        body,
        hashtags,
        mentions,
        media_type,
        media_urls,
        current_likes,
        current_comments_count,
        current_views,
        current_shares,
        platform_data,
        published_at,
        first_collected_at,
        last_collected_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, now(), now())
      ON CONFLICT (source_id, external_id) DO UPDATE SET
        actor_id = COALESCE(EXCLUDED.actor_id, contents.actor_id),
        content_type = COALESCE(EXCLUDED.content_type, contents.content_type),
        url = COALESCE(EXCLUDED.url, contents.url),
        body = COALESCE(EXCLUDED.body, contents.body),
        hashtags = CASE WHEN array_length(EXCLUDED.hashtags, 1) > 0 THEN EXCLUDED.hashtags ELSE contents.hashtags END,
        mentions = CASE WHEN array_length(EXCLUDED.mentions, 1) > 0 THEN EXCLUDED.mentions ELSE contents.mentions END,
        media_type = COALESCE(EXCLUDED.media_type, contents.media_type),
        media_urls = CASE WHEN array_length(EXCLUDED.media_urls, 1) > 0 THEN EXCLUDED.media_urls ELSE contents.media_urls END,
        current_likes = EXCLUDED.current_likes,
        current_comments_count = EXCLUDED.current_comments_count,
        current_views = COALESCE(EXCLUDED.current_views, contents.current_views),
        current_shares = COALESCE(EXCLUDED.current_shares, contents.current_shares),
        platform_data = contents.platform_data || EXCLUDED.platform_data,
        published_at = COALESCE(EXCLUDED.published_at, contents.published_at),
        last_collected_at = now()
      RETURNING *;
    `;

    const res = await query<ContentRecord>(sql, [
      content.source_id,
      content.actor_id,
      content.external_id,
      content.content_type,
      content.url,
      content.body,
      content.hashtags,
      content.mentions,
      content.media_type,
      content.media_urls,
      content.current_likes,
      content.current_comments_count,
      content.current_views,
      content.current_shares,
      content.platform_data,
      content.published_at,
    ]);

    return res.rows[0];
  }

  /**
   * Find content by source_id and external_id.
   */
  async findByExternalId(sourceId: string, externalId: string): Promise<ContentRecord | null> {
    const res = await query<ContentRecord>(
      'SELECT * FROM contents WHERE source_id = $1 AND external_id = $2',
      [sourceId, externalId]
    );
    return res.rows[0] || null;
  }
}
