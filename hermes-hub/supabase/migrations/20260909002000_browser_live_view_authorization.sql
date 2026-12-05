-- The live-view gateway revalidates signed owner subjects server-to-server.
-- service_role intentionally cannot SELECT these tables directly. Expose only
-- the exact eligible session projection; retain the existing table ACLs/RLS.
create or replace function public.authorize_browser_live_view(
  p_session_id uuid,
  p_user_id uuid,
  p_organization_id uuid
)
returns table (
  id uuid,
  owner_user_id uuid,
  organization_id uuid,
  provider text,
  provider_session_id text,
  status text,
  desired_state text,
  expires_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select s.id, s.owner_user_id, s.organization_id, s.provider::text,
    s.provider_session_id, s.status::text, s.desired_state::text, s.expires_at
  from public.browser_sessions as s
  where s.id = p_session_id
    and s.owner_user_id = p_user_id
    and s.organization_id = p_organization_id
    and s.provider = 'steel'
    and s.provider_session_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    and s.status in ('running', 'paused', 'takeover')
    and s.expires_at > pg_catalog.now()
    and exists (
      select 1 from public.memberships as m
      where m.user_id = p_user_id
        and m.organization_id = p_organization_id
        and m.status = 'active'
    );
$$;

revoke all on function public.authorize_browser_live_view(uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.authorize_browser_live_view(uuid, uuid, uuid)
  to service_role;
