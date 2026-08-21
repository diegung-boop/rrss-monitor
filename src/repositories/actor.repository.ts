import { query } from '../lib/db';
import { NormalizedActor } from '../domain/types';

export interface ActorRecord extends NormalizedActor {
  id: string;
  first_collected_at: Date;
  last_collected_at: Date;
  created_at: Date;
  updated_at: Date;
}

export class ActorRepository {
  /**
   * Upsert a normalized actor.
   * On Conflict:
   * - Keeps first_collected_at unchanged.
   * - Updates last_collected_at to now().
   * - Uses COALESCE to prevent overwriting existing valid values with null.
   */
  async upsert(actor: NormalizedActor): Promise<ActorRecord> {
    const sql = `
      INSERT INTO actors (
        source_id,
        external_id,
        platform_username,
        display_name,
        bio,
        avatar_url,
        profile_url,
        is_verified,
        current_followers,
        current_following,
        current_posts_count,
        platform_data,
        first_collected_at,
        last_collected_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now(), now())
      ON CONFLICT (source_id, external_id) DO UPDATE SET
        platform_username = COALESCE(EXCLUDED.platform_username, actors.platform_username),
        display_name = COALESCE(EXCLUDED.display_name, actors.display_name),
        bio = COALESCE(EXCLUDED.bio, actors.bio),
        avatar_url = COALESCE(EXCLUDED.avatar_url, actors.avatar_url),
        profile_url = COALESCE(EXCLUDED.profile_url, actors.profile_url),
        is_verified = COALESCE(EXCLUDED.is_verified, actors.is_verified),
        current_followers = COALESCE(EXCLUDED.current_followers, actors.current_followers),
        current_following = COALESCE(EXCLUDED.current_following, actors.current_following),
        current_posts_count = COALESCE(EXCLUDED.current_posts_count, actors.current_posts_count),
        platform_data = actors.platform_data || EXCLUDED.platform_data,
        last_collected_at = now()
      RETURNING *;
    `;

    const res = await query<ActorRecord>(sql, [
      actor.source_id,
      actor.external_id,
      actor.platform_username,
      actor.display_name,
      actor.bio,
      actor.avatar_url,
      actor.profile_url,
      actor.is_verified,
      actor.current_followers,
      actor.current_following,
      actor.current_posts_count,
      actor.platform_data,
    ]);

    return res.rows[0];
  }

  /**
   * Find actor by source_id and external_id.
   */
  async findByExternalId(sourceId: string, externalId: string): Promise<ActorRecord | null> {
    const res = await query<ActorRecord>(
      'SELECT * FROM actors WHERE source_id = $1 AND external_id = $2',
      [sourceId, externalId]
    );
    return res.rows[0] || null;
  }
}
