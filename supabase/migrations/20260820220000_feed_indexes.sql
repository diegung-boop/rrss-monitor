-- Unified Feed (Milestone 4): supports cursor/keyset pagination scoped by
-- source_id = ANY($sourceIds), ordered by recency or engagement, plus
-- efficient monitored-entity -> actor resolution.

-- Recency sort key. COALESCE(published_at, first_collected_at) is used instead of
-- published_at alone so content with an unknown publish date still sorts by when
-- it was collected, without needing NULLS-handling branches in the keyset predicate.
CREATE INDEX IF NOT EXISTS idx_contents_source_effective_time
  ON contents(source_id, (COALESCE(published_at, first_collected_at)) DESC, id DESC);

-- Engagement sort key ("maior engajamento" = current_likes + current_comments_count,
-- same definition as topEngagementContent in the Overview route). Both columns are
-- NOT NULL DEFAULT 0, so no NULL handling is required here.
CREATE INDEX IF NOT EXISTS idx_contents_source_engagement
  ON contents(source_id, ((current_likes + current_comments_count)) DESC, id DESC);

-- Supports resolving "which entity_source_links belong to monitored entity X" without
-- a sequential scan, used by the feed's entityId filter.
CREATE INDEX IF NOT EXISTS idx_entity_source_links_monitored_entity
  ON entity_source_links(monitored_entity_id) WHERE is_active = true;
