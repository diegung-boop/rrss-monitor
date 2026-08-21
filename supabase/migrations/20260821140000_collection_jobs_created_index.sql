-- Collection Jobs (Milestone 6): supports cursor/keyset pagination of a
-- workspace's jobs ordered by recency. workspace_id is a direct scalar
-- equality here (no ANY(array) fan-out like the Feed's source_id case),
-- so this should get clean Index Scan usage -- validated with EXPLAIN ANALYZE.

CREATE INDEX IF NOT EXISTS idx_collection_jobs_workspace_created
  ON collection_jobs(workspace_id, created_at DESC, id DESC);
