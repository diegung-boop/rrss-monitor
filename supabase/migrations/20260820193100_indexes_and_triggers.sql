-- =============================================================================
-- Migration 002: Indexes, Triggers, and Helper Functions
-- =============================================================================

-- =============================================================================
-- INDEXES
-- =============================================================================

-- actors: lookup by username within a source
CREATE INDEX IF NOT EXISTS idx_actors_source_username
  ON actors(source_id, platform_username);

-- contents: lookup by actor
CREATE INDEX IF NOT EXISTS idx_contents_actor
  ON contents(actor_id);

-- contents: lookup by source + published_at (feed queries)
CREATE INDEX IF NOT EXISTS idx_contents_source_published
  ON contents(source_id, published_at DESC);

-- contents: full-text search on body (future)
CREATE INDEX IF NOT EXISTS idx_contents_body_trgm
  ON contents USING gin(to_tsvector('portuguese', coalesce(body, '')));

-- interactions: lookup by content
CREATE INDEX IF NOT EXISTS idx_interactions_content
  ON interactions(content_id);

-- interactions: lookup parent (thread navigation)
CREATE INDEX IF NOT EXISTS idx_interactions_parent
  ON interactions(parent_interaction_id)
  WHERE parent_interaction_id IS NOT NULL;

-- metric_snapshots: time-series queries (the most critical index)
CREATE INDEX IF NOT EXISTS idx_metric_snapshots_entity_metric_time
  ON metric_snapshots(entity_type, entity_id, metric_name, captured_at DESC);

-- metric_snapshots: lookup by collection job (audit)
CREATE INDEX IF NOT EXISTS idx_metric_snapshots_job
  ON metric_snapshots(collection_job_id);

-- collection_jobs: active jobs by workspace
CREATE INDEX IF NOT EXISTS idx_collection_jobs_workspace_status
  ON collection_jobs(workspace_id, status);

-- collection_jobs: lookup by provider run ID (webhook matching)
CREATE INDEX IF NOT EXISTS idx_collection_jobs_provider_run
  ON collection_jobs(provider_run_id)
  WHERE provider_run_id IS NOT NULL;

-- raw_payloads: unprocessed items (processing queue)
CREATE INDEX IF NOT EXISTS idx_raw_payloads_unprocessed
  ON raw_payloads(collection_job_id, is_processed)
  WHERE is_processed = false;

-- raw_payloads: lookup by source + external_id (finding all observations of an object)
CREATE INDEX IF NOT EXISTS idx_raw_payloads_source_external
  ON raw_payloads(source_id, external_id);

-- entity_source_links: active links for collection scheduling
CREATE INDEX IF NOT EXISTS idx_entity_source_links_active
  ON entity_source_links(source_id, is_active)
  WHERE is_active = true;

-- monitored_entities: active entities by workspace
CREATE INDEX IF NOT EXISTS idx_monitored_entities_workspace_active
  ON monitored_entities(workspace_id, is_active)
  WHERE is_active = true;

-- =============================================================================
-- UPDATED_AT TRIGGER FUNCTION
-- =============================================================================
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Apply updated_at trigger to all tables that have the column
DO $$
DECLARE
  tbl text;
BEGIN
  FOR tbl IN
    SELECT unnest(ARRAY[
      'organizations',
      'workspaces',
      'sources',
      'monitored_entities',
      'entity_source_links',
      'actors',
      'contents'
    ])
  LOOP
    EXECUTE format(
      'CREATE TRIGGER set_updated_at BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION update_updated_at_column()',
      tbl
    );
  END LOOP;
END;
$$;
