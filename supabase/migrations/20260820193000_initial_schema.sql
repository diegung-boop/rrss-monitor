-- =============================================================================
-- Migration 001: Initial Schema
-- Sentinela — Social & Media Intelligence Platform
--
-- Creates all core tables for the first vertical:
--   organizations, workspaces, sources, monitored_entities, entity_source_links,
--   actors, contents, interactions, metric_snapshots, collection_jobs, raw_payloads
--
-- Design principles:
--   - Source-agnostic: no table names reference specific platforms
--   - Idempotency: UNIQUE(source_id, external_id) on normalized tables
--   - RAW preservation: raw_payloads stores untouched provider payloads
--   - Change-only metrics: metric_snapshots with previous_value for delta tracking
-- =============================================================================

-- Enable UUID generation
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- =============================================================================
-- 1. organizations
-- =============================================================================
CREATE TABLE IF NOT EXISTS organizations (
  id          uuid        PRIMARY KEY DEFAULT uuid_generate_v4(),
  name        text        NOT NULL,
  slug        text        UNIQUE NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE organizations IS 'Top-level tenant. Groups workspaces.';

-- =============================================================================
-- 2. workspaces
-- =============================================================================
CREATE TABLE IF NOT EXISTS workspaces (
  id                uuid        PRIMARY KEY DEFAULT uuid_generate_v4(),
  organization_id   uuid        NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name              text        NOT NULL,
  slug              text        NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),

  UNIQUE(organization_id, slug)
);

COMMENT ON TABLE workspaces IS 'Isolated monitoring workspace within an organization.';

-- =============================================================================
-- 3. sources
-- =============================================================================
CREATE TABLE IF NOT EXISTS sources (
  id            uuid        PRIMARY KEY DEFAULT uuid_generate_v4(),
  workspace_id  uuid        NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  type          text        NOT NULL,  -- 'instagram', 'facebook', 'twitter', etc.
  name          text,                  -- Human-friendly label
  config        jsonb       NOT NULL DEFAULT '{}',  -- Source-specific config (e.g., Apify actor ID)
  is_active     boolean     NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),

  UNIQUE(workspace_id, type)
);

COMMENT ON TABLE sources IS 'A data source type configured for a workspace. One per platform per workspace.';
COMMENT ON COLUMN sources.type IS 'Platform identifier: instagram, facebook, twitter, youtube, tiktok, news, etc.';
COMMENT ON COLUMN sources.config IS 'Source-specific configuration. For Apify: { "actorId": "apify/instagram-scraper" }';

-- =============================================================================
-- 4. monitored_entities
-- =============================================================================
CREATE TABLE IF NOT EXISTS monitored_entities (
  id            uuid        PRIMARY KEY DEFAULT uuid_generate_v4(),
  workspace_id  uuid        NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  entity_type   text        NOT NULL,  -- 'person', 'organization', 'media_outlet', 'topic', 'keyword'
  name          text        NOT NULL,
  description   text,
  metadata      jsonb       NOT NULL DEFAULT '{}',  -- Flexible data: party, role, etc.
  is_active     boolean     NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE monitored_entities IS 'A real-world entity being monitored (person, org, topic, etc.).';

-- =============================================================================
-- 5. entity_source_links
-- =============================================================================
CREATE TABLE IF NOT EXISTS entity_source_links (
  id                    uuid        PRIMARY KEY DEFAULT uuid_generate_v4(),
  monitored_entity_id   uuid        NOT NULL REFERENCES monitored_entities(id) ON DELETE CASCADE,
  source_id             uuid        NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  platform_identifier   text        NOT NULL,  -- Username or platform ID (e.g., '@politicox')
  actor_id              uuid,                   -- Populated after first collection resolves the actor
  collection_config     jsonb       NOT NULL DEFAULT '{}',  -- Frequency, depth, etc.
  is_active             boolean     NOT NULL DEFAULT true,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),

  UNIQUE(source_id, platform_identifier)
);

COMMENT ON TABLE entity_source_links IS 'Links a monitored entity to its account/presence on a specific platform.';
COMMENT ON COLUMN entity_source_links.platform_identifier IS 'The username, handle, or ID on the platform. E.g., "natgeo" for Instagram.';
COMMENT ON COLUMN entity_source_links.actor_id IS 'FK to actors. Populated after the first successful collection resolves this identifier to a concrete actor.';

-- =============================================================================
-- 6. actors
-- =============================================================================
CREATE TABLE IF NOT EXISTS actors (
  id                    uuid        PRIMARY KEY DEFAULT uuid_generate_v4(),
  source_id             uuid        NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  external_id           text        NOT NULL,  -- Native platform ID
  platform_username     text,
  display_name          text,
  bio                   text,
  avatar_url            text,
  profile_url           text,
  is_verified           boolean,
  current_followers     bigint,
  current_following     bigint,
  current_posts_count   bigint,
  platform_data         jsonb       NOT NULL DEFAULT '{}',  -- Platform-specific extra fields
  first_collected_at    timestamptz NOT NULL DEFAULT now(),
  last_collected_at     timestamptz NOT NULL DEFAULT now(),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),

  UNIQUE(source_id, external_id)
);

COMMENT ON TABLE actors IS 'Normalized representation of an account/profile on any platform.';
COMMENT ON COLUMN actors.external_id IS 'The native ID from the platform. Combined with source_id forms the idempotency key.';

-- Add FK from entity_source_links to actors (now that actors table exists)
ALTER TABLE entity_source_links
  ADD CONSTRAINT fk_entity_source_links_actor
  FOREIGN KEY (actor_id) REFERENCES actors(id) ON DELETE SET NULL;

-- =============================================================================
-- 7. contents
-- =============================================================================
CREATE TABLE IF NOT EXISTS contents (
  id                        uuid        PRIMARY KEY DEFAULT uuid_generate_v4(),
  source_id                 uuid        NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  actor_id                  uuid        NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
  external_id               text        NOT NULL,
  content_type              text,       -- 'post', 'reel', 'story', 'tweet', 'article'
  url                       text,       -- Permalink
  body                      text,       -- Caption / text content
  hashtags                  text[]      NOT NULL DEFAULT '{}',
  mentions                  text[]      NOT NULL DEFAULT '{}',
  media_type                text,       -- 'image', 'video', 'carousel', 'text_only'
  media_urls                text[]      NOT NULL DEFAULT '{}',
  current_likes             bigint      NOT NULL DEFAULT 0,
  current_comments_count    bigint      NOT NULL DEFAULT 0,
  current_views             bigint,
  current_shares            bigint,
  platform_data             jsonb       NOT NULL DEFAULT '{}',
  published_at              timestamptz,
  first_collected_at        timestamptz NOT NULL DEFAULT now(),
  last_collected_at         timestamptz NOT NULL DEFAULT now(),
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now(),

  UNIQUE(source_id, external_id)
);

COMMENT ON TABLE contents IS 'Normalized representation of any published content (post, reel, tweet, article, etc.).';

-- =============================================================================
-- 8. interactions
-- =============================================================================
CREATE TABLE IF NOT EXISTS interactions (
  id                        uuid        PRIMARY KEY DEFAULT uuid_generate_v4(),
  source_id                 uuid        NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  content_id                uuid        NOT NULL REFERENCES contents(id) ON DELETE CASCADE,
  actor_id                  uuid        REFERENCES actors(id) ON DELETE SET NULL,
  external_id               text        NOT NULL,
  interaction_type          text,       -- 'comment', 'reply', 'share', 'quote'
  body                      text,
  author_external_id        text,       -- External ID of the author
  author_username           text,       -- Username of the author
  parent_interaction_id     uuid        REFERENCES interactions(id) ON DELETE SET NULL,
  current_likes             bigint      NOT NULL DEFAULT 0,
  platform_data             jsonb       NOT NULL DEFAULT '{}',
  published_at              timestamptz,
  first_collected_at        timestamptz NOT NULL DEFAULT now(),
  last_collected_at         timestamptz NOT NULL DEFAULT now(),
  created_at                timestamptz NOT NULL DEFAULT now(),

  UNIQUE(source_id, external_id)
);

COMMENT ON TABLE interactions IS 'Comments, replies, shares — any interaction with a content item.';

-- =============================================================================
-- 9. collection_jobs
-- =============================================================================
CREATE TABLE IF NOT EXISTS collection_jobs (
  id                  uuid        PRIMARY KEY DEFAULT uuid_generate_v4(),
  workspace_id        uuid        NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  source_id           uuid        NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  job_type            text        NOT NULL,      -- 'profile', 'posts', 'comments', 'full'
  status              text        NOT NULL DEFAULT 'pending',  -- 'pending','dispatched','running','processing','completed','failed','partial'
  target_identifier   text,                      -- Username or URL being collected
  input_params        jsonb       NOT NULL DEFAULT '{}',
  provider            text,                      -- 'apify', 'custom', etc.
  provider_run_id     text,                      -- External run ID (e.g., Apify run ID)
  result_summary      jsonb,                     -- { items_collected, items_created, items_updated, errors }
  retry_count         int         NOT NULL DEFAULT 0,
  max_retries         int         NOT NULL DEFAULT 3,
  error_message       text,
  scheduled_at        timestamptz,
  started_at          timestamptz,
  completed_at        timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT valid_status CHECK (
    status IN ('pending', 'dispatched', 'running', 'processing', 'completed', 'failed', 'partial')
  )
);

COMMENT ON TABLE collection_jobs IS 'Tracks each collection execution with full lifecycle and audit trail.';

-- =============================================================================
-- 10. raw_payloads
-- =============================================================================
CREATE TABLE IF NOT EXISTS raw_payloads (
  id                  uuid        PRIMARY KEY DEFAULT uuid_generate_v4(),
  collection_job_id   uuid        NOT NULL REFERENCES collection_jobs(id) ON DELETE CASCADE,
  source_id           uuid        NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  external_id         text,                      -- External ID from the payload (when available)
  content_type        text,                      -- 'profile', 'post', 'comment'
  payload             jsonb       NOT NULL,      -- Original provider payload, NEVER modified
  is_processed        boolean     NOT NULL DEFAULT false,
  processing_error    text,
  collected_at        timestamptz NOT NULL DEFAULT now(),

  -- Idempotency PER JOB: same object won't be stored twice within the same job.
  -- Different jobs CAN store the same object (preserving historical observations).
  UNIQUE(collection_job_id, source_id, external_id)
);

COMMENT ON TABLE raw_payloads IS 'Stores untouched provider payloads. Each job preserves its own observation of each object.';
COMMENT ON COLUMN raw_payloads.payload IS 'Original JSON from the provider. Never modified after insertion.';

-- =============================================================================
-- 11. metric_snapshots
-- =============================================================================
CREATE TABLE IF NOT EXISTS metric_snapshots (
  id                  uuid        PRIMARY KEY DEFAULT uuid_generate_v4(),
  source_id           uuid        NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  entity_type         text        NOT NULL,      -- 'actor', 'content', 'interaction'
  entity_id           uuid        NOT NULL,      -- Polymorphic FK (no formal constraint)
  metric_name         text        NOT NULL,      -- 'followers', 'likes', 'views', 'comments_count'
  value               bigint      NOT NULL,
  previous_value      bigint,                    -- Previous value (null for initial snapshot)
  collection_job_id   uuid        REFERENCES collection_jobs(id) ON DELETE SET NULL,
  captured_at         timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT valid_entity_type CHECK (
    entity_type IN ('actor', 'content', 'interaction')
  )
);

COMMENT ON TABLE metric_snapshots IS 'Change-only metric history. A new row is inserted ONLY when the value differs from the previous snapshot.';
COMMENT ON COLUMN metric_snapshots.previous_value IS 'The value before this change. NULL for the initial snapshot. Enables delta calculation without window functions.';
COMMENT ON COLUMN metric_snapshots.entity_id IS 'Polymorphic reference to actors.id, contents.id, or interactions.id based on entity_type.';
