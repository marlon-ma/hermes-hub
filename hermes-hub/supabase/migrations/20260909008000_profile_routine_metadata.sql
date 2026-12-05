-- Native Cron identity is (runtime, profile, job); descriptions remain metadata.
alter table public.runtime_agent_routines
  add column profile text not null default 'default'
  check (profile ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$');
alter table public.runtime_agent_routines
  drop constraint runtime_agent_routines_runtime_id_routine_id_key,
  add unique (runtime_id, profile, routine_id);
grant select (profile) on public.runtime_agent_routines to authenticated;

create or replace function private.runtime_routine_profile_registered(target_runtime_id uuid, target_profile text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.agent_installations as installation
    join public.runtime_instances as runtime on runtime.id = installation.runtime_id
    where runtime.id = target_runtime_id and installation.profile = target_profile
      and installation.status = 'active' and installation.organization_id = runtime.organization_id
      and (not private.is_job_hunt_agent_definition(installation.agent_definition_id)
        or private.job_hunt_runtime_allowed(runtime.id))
  );
$$;

create or replace function private.can_read_runtime_profile_routines(target_runtime_id uuid, target_profile text)
returns boolean language sql stable security definer set search_path = '' as $$
  select private.can_read_runtime_routines(target_runtime_id) and (
    target_profile = 'default' or (
      private.runtime_routine_profile_registered(target_runtime_id, target_profile)
      and exists (
        select 1 from public.agent_installations as installation
        join public.runtime_instances as runtime on runtime.id = installation.runtime_id
        where installation.runtime_id = target_runtime_id and installation.profile = target_profile
          and installation.organization_id = runtime.organization_id and installation.status = 'active'
          and (not private.is_job_hunt_agent_definition(installation.agent_definition_id)
            or private.job_hunt_runtime_allowed(runtime.id))
          and (private.can_view_agent_definition(installation.agent_definition_id)
            or private.registrar_serves_runtime(target_runtime_id))
      )
    )
  );
$$;
revoke all on function private.runtime_routine_profile_registered(uuid,text) from public, anon;
revoke all on function private.can_read_runtime_profile_routines(uuid,text) from public, anon;
grant execute on function private.runtime_routine_profile_registered(uuid,text) to authenticated;
grant execute on function private.can_read_runtime_profile_routines(uuid,text) to authenticated;

create or replace function private.can_control_runtime_profile_routines(target_runtime_id uuid, target_profile text)
returns boolean language sql stable security definer set search_path = '' as $$
  select private.can_manage_runtime_routine_description(target_runtime_id) and (
    target_profile = 'default' or (
      private.can_read_runtime_profile_routines(target_runtime_id, target_profile)
      and exists (
        select 1 from public.agent_installations as installation
        join public.runtime_instances as runtime on runtime.id = installation.runtime_id
        where installation.runtime_id = target_runtime_id and installation.profile = target_profile
          and installation.organization_id = runtime.organization_id and installation.status = 'active'
          and (not private.is_job_hunt_agent_definition(installation.agent_definition_id)
            or private.job_hunt_runtime_allowed(runtime.id))
          and (private.can_run_agent_definition(installation.agent_definition_id)
            or private.registrar_serves_runtime(target_runtime_id))
      )
    )
  );
$$;
revoke all on function private.can_control_runtime_profile_routines(uuid,text) from public, anon;
grant execute on function private.can_control_runtime_profile_routines(uuid,text) to authenticated;

-- Existing permissive owner/company policies must not expose named profiles
-- that the caller cannot access through the scoped RPCs.
create policy "named routine profiles require active authorization"
on public.runtime_agent_routines as restrictive for select to authenticated
using (
  profile = 'default'
  or private.can_read_runtime_profile_routines(runtime_id, profile)
  or (private.runtime_worker_serves_runtime(runtime_id)
    and private.runtime_routine_profile_registered(runtime_id, profile))
);

create or replace function public.sync_runtime_profile_routines(
  p_runtime_id uuid,
  p_profile text,
  p_routines jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_org uuid;
  target_user uuid;
  target_mode text;
begin
  if not (select private.runtime_worker_serves_runtime(p_runtime_id)) then
    raise insufficient_privilege using message = 'A Runtime Worker can only sync routines for its own runtime.';
  end if;
  if p_profile is null or p_profile !~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' then
    raise invalid_parameter_value using message = 'Provide a valid profile.';
  end if;
  if p_profile <> 'default' and not private.runtime_routine_profile_registered(p_runtime_id, p_profile) then
    raise insufficient_privilege using message = 'This profile is not actively registered for this runtime.';
  end if;
  if jsonb_typeof(p_routines) is distinct from 'array' then
    raise invalid_parameter_value using message = 'Routines snapshot must be a JSON array.';
  end if;
  if jsonb_array_length(p_routines) > 500 then
    raise invalid_parameter_value using message = 'Too many routines in one snapshot.';
  end if;

  if exists (select 1 from jsonb_array_elements(p_routines) as item
      where jsonb_typeof(item) <> 'object'
        or coalesce(item->>'routine_id', '') !~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'
        or coalesce(nullif(item->>'schedule_kind', ''), 'cron') not in ('cron', 'interval')) then
    raise invalid_parameter_value using message = 'Invalid routine snapshot entry.';
  end if;

  select runtime.organization_id, runtime.user_id, runtime.workspace_mode
    into target_org, target_user, target_mode
  from public.runtime_instances as runtime
  where runtime.id = p_runtime_id;
  if target_org is null or (target_user is null and target_mode is distinct from 'company') then
    raise object_not_in_prerequisite_state using message = 'Runtime instance is not registered with a valid owner or company workspace.';
  end if;

  delete from public.runtime_agent_routines
  where runtime_id = p_runtime_id and profile = p_profile
    and routine_id not in (
      select item->>'routine_id'
      from jsonb_array_elements(p_routines) as item
      where item->>'routine_id' is not null
    );

  -- Description intentionally remains absent from both INSERT and UPDATE:
  -- only the owner/operator/registrar metadata RPC may author that field.
  insert into public.runtime_agent_routines (
    runtime_id, profile, organization_id, user_id, routine_id, name, schedule_kind,
    schedule_display, enabled, delivery_target, next_run_at, last_run_at,
    last_run_ok, synced_at, updated_at
  )
  select
    p_runtime_id, p_profile, target_org, target_user,
    item->>'routine_id',
    coalesce(nullif(item->>'name', ''), item->>'routine_id'),
    coalesce(nullif(item->>'schedule_kind', ''), 'cron'),
    coalesce(item->>'schedule_display', ''),
    coalesce((item->>'enabled')::boolean, true),
    nullif(item->>'delivery_target', ''),
    nullif(item->>'next_run_at', '')::timestamptz,
    nullif(item->>'last_run_at', '')::timestamptz,
    case when item ? 'last_run_ok' and item->>'last_run_ok' is not null
      then (item->>'last_run_ok')::boolean end,
    now(), now()
  from jsonb_array_elements(p_routines) as item
  where item->>'routine_id' ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'
    and coalesce(nullif(item->>'schedule_kind', ''), 'cron') in ('cron', 'interval')
  on conflict (runtime_id, profile, routine_id) do update set
    organization_id = excluded.organization_id,
    user_id = excluded.user_id,
    name = excluded.name,
    schedule_kind = excluded.schedule_kind,
    schedule_display = excluded.schedule_display,
    enabled = excluded.enabled,
    delivery_target = excluded.delivery_target,
    next_run_at = excluded.next_run_at,
    last_run_at = excluded.last_run_at,
    last_run_ok = excluded.last_run_ok,
    synced_at = excluded.synced_at,
    updated_at = excluded.updated_at;
end;
$$;

create or replace function public.list_runtime_profile_routines(target_runtime_id uuid, target_profile text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if target_profile is null or target_profile !~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' then
    raise invalid_parameter_value using message = 'Provide a valid profile.';
  end if;
  if not (select private.can_read_runtime_profile_routines(target_runtime_id, target_profile)) then
    raise insufficient_privilege using message = 'You cannot view this runtime''s routines.';
  end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'routine_id', routine.routine_id,
      'profile', routine.profile,
      'name', routine.name,
      'description', routine.description,
      'schedule_kind', routine.schedule_kind,
      'schedule_display', routine.schedule_display,
      'enabled', routine.enabled,
      'delivery_target', routine.delivery_target,
      'next_run_at', routine.next_run_at,
      'last_run_at', routine.last_run_at,
      'last_run_ok', routine.last_run_ok,
      'synced_at', routine.synced_at
    ) order by routine.name, routine.routine_id), '[]'::jsonb)
    from public.runtime_agent_routines as routine
    where routine.runtime_id = target_runtime_id and routine.profile = target_profile
  );
end;
$$;

create or replace function public.set_runtime_profile_routine_description(
  target_runtime_id uuid,
  target_profile text,
  target_routine_id text,
  target_description text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  saved jsonb;
begin
  if target_profile is null or target_profile !~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' then
    raise invalid_parameter_value using message = 'Provide a valid profile.';
  end if;
  if not (select private.can_control_runtime_profile_routines(target_runtime_id, target_profile)) then
    raise insufficient_privilege using message = 'You cannot manage this runtime''s routine descriptions.';
  end if;
  if target_routine_id is null or target_routine_id !~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'
    or target_description is null or char_length(target_description) > 600 then
    raise invalid_parameter_value using message = 'Provide a valid routine and a description of at most 600 characters.';
  end if;

  update public.runtime_agent_routines as routine
    set description = target_description, updated_at = now()
    where routine.runtime_id = target_runtime_id and routine.profile = target_profile and routine.routine_id = target_routine_id
    returning jsonb_build_object('profile', routine.profile, 'routine_id', routine.routine_id, 'name', routine.name, 'description', routine.description)
    into saved;
  if saved is null then
    raise no_data_found using message = 'This routine is not available. Refresh schedules before retrying.';
  end if;
  return saved;
end;
$$;

-- Old workers and clients always address default, regardless of named stores.
create or replace function public.sync_runtime_agent_routines(p_runtime_id uuid, p_routines jsonb)
returns void language sql security definer set search_path = '' as $$
  select public.sync_runtime_profile_routines(p_runtime_id, 'default', p_routines);
$$;
create or replace function public.list_runtime_routines(target_runtime_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(item - 'profile'), '[]'::jsonb)
  from jsonb_array_elements(public.list_runtime_profile_routines(target_runtime_id, 'default')) as item;
$$;
create or replace function public.set_runtime_routine_description(target_runtime_id uuid, target_routine_id text, target_description text)
returns jsonb language sql security definer set search_path = '' as $$
  select public.set_runtime_profile_routine_description(target_runtime_id, 'default', target_routine_id, target_description) - 'profile';
$$;

create or replace function public.list_runtime_routine_profiles(target_runtime_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.can_read_runtime_routines(target_runtime_id) then
    raise insufficient_privilege using message = 'You cannot view this runtime''s routines.';
  end if;
  return jsonb_build_array(jsonb_build_object('installation_id', null, 'agent_definition_id', null, 'profile', 'default', 'display_name', 'Default', 'can_control', private.can_control_runtime_profile_routines(target_runtime_id, 'default'))) || (
    select coalesce(jsonb_agg(jsonb_build_object(
      'installation_id', installation.id,
      'agent_definition_id', installation.agent_definition_id,
      'profile', installation.profile,
      'display_name', installation.display_name,
      'can_control', private.can_control_runtime_profile_routines(target_runtime_id, installation.profile)
    ) order by installation.profile, installation.id), '[]'::jsonb)
    from public.agent_installations as installation
    join public.runtime_instances as runtime on runtime.id = installation.runtime_id
    where installation.runtime_id = target_runtime_id
      and installation.organization_id = runtime.organization_id
      and installation.status = 'active' and installation.profile <> 'default'
      and installation.profile ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$'
      and (not private.is_job_hunt_agent_definition(installation.agent_definition_id)
        or private.job_hunt_runtime_allowed(runtime.id))
      and (private.can_view_agent_definition(installation.agent_definition_id)
        or private.registrar_serves_runtime(target_runtime_id))
  );
end;
$$;

revoke all on function public.sync_runtime_profile_routines(uuid,text,jsonb) from public, anon;
revoke all on function public.list_runtime_profile_routines(uuid,text) from public, anon;
revoke all on function public.set_runtime_profile_routine_description(uuid,text,text,text) from public, anon;
revoke all on function public.list_runtime_routine_profiles(uuid) from public, anon;
grant execute on function public.sync_runtime_profile_routines(uuid,text,jsonb) to authenticated;
grant execute on function public.list_runtime_profile_routines(uuid,text) to authenticated;
grant execute on function public.set_runtime_profile_routine_description(uuid,text,text,text) to authenticated;
grant execute on function public.list_runtime_routine_profiles(uuid) to authenticated;
-- CREATE OR REPLACE retains the existing default-wrapper grants.
