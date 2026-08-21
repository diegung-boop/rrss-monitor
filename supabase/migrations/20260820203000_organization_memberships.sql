-- =============================================================================
-- Migration 003: Organization Memberships
-- Creates memberships table to associate auth.users with organizations for multi-tenant isolation.
-- =============================================================================

CREATE TABLE IF NOT EXISTS organization_memberships (
  id              uuid        PRIMARY KEY DEFAULT uuid_generate_v4(),
  organization_id uuid        NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id         uuid        NOT NULL, -- References auth.users(id) in Supabase Auth
  role            text        NOT NULL DEFAULT 'member', -- 'admin', 'member'
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),

  UNIQUE(organization_id, user_id)
);

COMMENT ON TABLE organization_memberships IS 'Links auth.users to organizations, enabling multi-tenant isolation.';
