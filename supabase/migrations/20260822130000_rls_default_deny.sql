-- M7-A Foundation: reproduce the remote Supabase default-deny posture.
--
-- RLS is intentionally not FORCEd: the application connects through the direct
-- database role, while anon/authenticated Data API roles have no policies.

ALTER TABLE public.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.organization_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.monitored_entities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.entity_source_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.actors ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.interactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.collection_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.collection_job_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.collection_job_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.raw_payloads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.metric_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public._migrations ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.collection_job_attempts FROM anon, authenticated;
REVOKE ALL ON TABLE public.collection_job_events FROM anon, authenticated;
REVOKE ALL ON TABLE public._migrations FROM anon, authenticated;

COMMENT ON TABLE public.collection_job_attempts IS
  'Execution attempts. RLS default-deny applies to Data API roles; direct DB application access remains server-side.';
COMMENT ON TABLE public.collection_job_events IS
  'Append-only lifecycle audit stream. RLS default-deny applies to Data API roles.';
