-- The registry authenticates the profile claim before calling this resolver.
-- Explicit model arguments are assertions only; they never switch identity.
-- Existing browser policy, owner/profile checks and sharing gates stay intact.
create or replace function private.browser_installation_for_profile(
  target_runtime_id uuid, target_profile text,
  target_slug text default null, target_installation_id text default null
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  matches uuid[];
  installation_id uuid;
  registered_slug text;
begin
  if not (select private.registrar_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This registrar is not authorized for that runtime.';
  end if;
  if target_profile is null or target_profile !~ '^[a-z0-9][a-z0-9-]{0,63}$' then
    raise check_violation using message = 'missing_agent_context';
  end if;
  select array_agg(inst.id) into matches
    from public.agent_installations inst
    where inst.runtime_id = target_runtime_id
      and coalesce(nullif(inst.profile, ''), 'default') = target_profile
      and inst.status = 'active';
  if coalesce(cardinality(matches), 0) = 0 then
    raise insufficient_privilege using message = 'agent_not_found';
  end if;
  if cardinality(matches) <> 1 then
    raise insufficient_privilege using message = 'agent_context_ambiguous';
  end if;
  installation_id := matches[1];
  if nullif(trim(target_installation_id), '') is not null
     and target_installation_id <> installation_id::text then
    raise insufficient_privilege using message = 'agent_context_mismatch';
  end if;
  if nullif(trim(target_slug), '') is not null then
    select definition.slug into registered_slug
      from public.agent_installations inst
      join public.agent_definitions definition on definition.id = inst.agent_definition_id
      where inst.id = installation_id;
    if registered_slug is null or registered_slug not in (
      trim(target_slug), left(trim(target_slug),53) || '-' || left(replace(target_runtime_id::text,'-',''),8)
    ) then
      raise insufficient_privilege using message = 'agent_context_mismatch';
    end if;
  end if;
  return installation_id;
end;
$$;
create or replace function public.browser_installation_for_profile(
  target_runtime_id uuid, target_profile text,
  target_slug text default null, target_installation_id text default null
) returns uuid language sql security invoker set search_path = '' as $$
  select private.browser_installation_for_profile(target_runtime_id,target_profile,target_slug,target_installation_id);
$$;
revoke all on function private.browser_installation_for_profile(uuid,text,text,text) from public, anon;
revoke all on function public.browser_installation_for_profile(uuid,text,text,text) from public, anon;
grant execute on function private.browser_installation_for_profile(uuid,text,text,text) to authenticated;
grant execute on function public.browser_installation_for_profile(uuid,text,text,text) to authenticated;
