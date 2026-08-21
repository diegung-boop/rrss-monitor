-- Content Detail (Milestone 5): supports cursor/keyset pagination of a single
-- content's interactions (comments), ordered by recency or by likes ("top").
-- content_id is always a scalar equality here (comments belong to one content),
-- so this doesn't hit the ANY(array)-defeats-index-order pitfall found for the
-- Feed's source_id filter in Milestone 4 -- validated with EXPLAIN ANALYZE anyway.

CREATE INDEX IF NOT EXISTS idx_interactions_content_recent
  ON interactions(content_id, (COALESCE(published_at, first_collected_at)) DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_interactions_content_likes
  ON interactions(content_id, current_likes DESC, id DESC);
