import { query } from '../lib/db';
import { NormalizedInteraction } from '../domain/types';

export interface InteractionRecord extends Omit<NormalizedInteraction, 'published_at'> {
  id: string;
  published_at: Date | null;
  first_collected_at: Date;
  last_collected_at: Date;
  created_at: Date;
}

export class InteractionRepository {
  /**
   * Upsert a normalized interaction (comment/reply).
   * On Conflict:
   * - Keeps first_collected_at unchanged.
   * - Updates last_collected_at to now().
   * - Uses COALESCE to prevent overwriting existing static values with null.
   * - Updates dynamic metric fields to new values.
   */
  async upsert(interaction: NormalizedInteraction): Promise<InteractionRecord> {
    const sql = `
      INSERT INTO interactions (
        source_id,
        content_id,
        actor_id,
        external_id,
        interaction_type,
        body,
        author_external_id,
        author_username,
        parent_interaction_id,
        current_likes,
        platform_data,
        published_at,
        first_collected_at,
        last_collected_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now(), now())
      ON CONFLICT (source_id, external_id) DO UPDATE SET
        actor_id = COALESCE(EXCLUDED.actor_id, interactions.actor_id),
        body = COALESCE(EXCLUDED.body, interactions.body),
        author_external_id = COALESCE(EXCLUDED.author_external_id, interactions.author_external_id),
        author_username = COALESCE(EXCLUDED.author_username, interactions.author_username),
        parent_interaction_id = COALESCE(EXCLUDED.parent_interaction_id, interactions.parent_interaction_id),
        current_likes = EXCLUDED.current_likes,
        platform_data = interactions.platform_data || EXCLUDED.platform_data,
        published_at = COALESCE(EXCLUDED.published_at, interactions.published_at),
        last_collected_at = now()
      RETURNING *;
    `;

    const res = await query<InteractionRecord>(sql, [
      interaction.source_id,
      interaction.content_id,
      interaction.actor_id,
      interaction.external_id,
      interaction.interaction_type,
      interaction.body,
      interaction.author_external_id,
      interaction.author_username,
      interaction.parent_interaction_id,
      interaction.current_likes,
      interaction.platform_data,
      interaction.published_at,
    ]);

    return res.rows[0];
  }

  /**
   * Find interaction by source_id and external_id.
   */
  async findByExternalId(sourceId: string, externalId: string): Promise<InteractionRecord | null> {
    const res = await query<InteractionRecord>(
      'SELECT * FROM interactions WHERE source_id = $1 AND external_id = $2',
      [sourceId, externalId]
    );
    return res.rows[0] || null;
  }
}
