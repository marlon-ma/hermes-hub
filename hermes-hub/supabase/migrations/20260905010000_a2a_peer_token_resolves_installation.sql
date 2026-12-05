-- The A2A front door runs with the service role, which has no SELECT on
-- agent_installations by design (42501 on the first live call, 2026-09-05).
-- Resolve the token *and* the installation it may reach in one definer call
-- instead of granting the service role a table read.

drop function if exists public.resolve_a2a_peer_token(text);

create or replace function public.resolve_a2a_peer_token(target_token_hash text)
returns table (
  token_id uuid,
  agent_definition_id uuid,
  organization_id uuid,
  owner_user_id uuid,
  peer_name text,
  runtime_id uuid,
  profile text,
  installation_status text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  found public.a2a_peer_tokens%rowtype;
  installation public.agent_installations%rowtype;
begin
  if target_token_hash is null or target_token_hash !~ '^[a-f0-9]{64}$' then
    return;
  end if;
  select * into found from public.a2a_peer_tokens as row_
  where row_.token_hash = target_token_hash
    and row_.revoked_at is null
    and (row_.expires_at is null or row_.expires_at > now());
  if found.id is null then
    return;
  end if;
  select * into installation from public.agent_installations as inst
  where inst.agent_definition_id = found.agent_definition_id
    and inst.organization_id = found.organization_id
    and inst.owner_user_id = found.owner_user_id
  order by inst.created_at
  limit 1;
  update public.a2a_peer_tokens set last_used_at = now() where id = found.id;
  return query select
    found.id, found.agent_definition_id, found.organization_id, found.owner_user_id, found.peer_name,
    installation.runtime_id, installation.profile, installation.status;
end;
$$;

revoke all on function public.resolve_a2a_peer_token(text) from public, anon, authenticated;
grant execute on function public.resolve_a2a_peer_token(text) to service_role;
