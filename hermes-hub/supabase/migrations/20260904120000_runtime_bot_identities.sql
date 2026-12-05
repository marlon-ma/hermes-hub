-- Bot identity sync.
--
-- Upstream hermes-agent (v0.21) treats a runtime profile as a "bot" when its
-- profile.yaml carries ui_meta['hermes-bots'] (title, description, avatar
-- shape + colour). The Hub already knows every installed Agent's name and
-- description; the runtime worker mirrors them into the profile so Bot Mode,
-- the Desktop roster and the Hub all show the same agent. This is the
-- worker-scoped read that feeds that sweep: one runtime at a time, only the
-- installations that live in a real profile directory, never archived ones.
create or replace function public.list_runtime_bot_identities(target_runtime_id uuid)
returns table (
  installation_id uuid,
  profile text,
  display_name text,
  slug text,
  description text,
  status text
)
language plpgsql
security definer
set search_path = ''
stable
as $$
begin
  if not (select private.runtime_worker_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This worker does not serve that runtime.';
  end if;
  return query
    select
      installation.id,
      installation.profile,
      installation.display_name,
      definition.slug,
      definition.description,
      installation.status
    from public.agent_installations as installation
    join public.agent_definitions as definition
      on definition.id = installation.agent_definition_id
    where installation.runtime_id = target_runtime_id
      and installation.profile <> 'default'
      and installation.status in ('active', 'paused', 'needs_auth')
    order by installation.profile;
end;
$$;

revoke all on function public.list_runtime_bot_identities(uuid) from public, anon;
grant execute on function public.list_runtime_bot_identities(uuid) to authenticated;
