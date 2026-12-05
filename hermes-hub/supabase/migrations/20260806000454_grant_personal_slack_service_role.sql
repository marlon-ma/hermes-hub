-- The Personal Slack ingress uses a dedicated server-only Supabase secret.
-- Grant only the relations the invoker RPC needs; authenticated users keep
-- their existing narrower column grants and RLS policies.

grant select on public.platform_identities to service_role;
grant select on public.runtime_workspace_access to service_role;
grant select on public.runtime_instances to service_role;
grant insert on public.runtime_jobs to service_role;
grant insert on public.personal_slack_deliveries to service_role;
