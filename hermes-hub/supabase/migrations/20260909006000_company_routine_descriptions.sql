-- Company schedules belong to their runtime and organization, not to a person.
-- The earlier ownerless-runtime sync no-op prevented their metadata from ever
-- reaching the Hub. Keep the runtime FK as the identity and allow a null owner.
alter table public.runtime_agent_routines alter column user_id drop not null;

create or replace function public.sync_runtime_agent_routines(
  p_runtime_id uuid,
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
  if jsonb_typeof(p_routines) is distinct from 'array' then
    raise invalid_parameter_value using message = 'Routines snapshot must be a JSON array.';
  end if;
  if jsonb_array_length(p_routines) > 500 then
    raise invalid_parameter_value using message = 'Too many routines in one snapshot.';
  end if;

  select runtime.organization_id, runtime.user_id, runtime.workspace_mode
    into target_org, target_user, target_mode
  from public.runtime_instances as runtime
  where runtime.id = p_runtime_id;
  if target_org is null or (target_user is null and target_mode is distinct from 'company') then
    raise object_not_in_prerequisite_state using message = 'Runtime instance is not registered with a valid owner or company workspace.';
  end if;

  delete from public.runtime_agent_routines
  where runtime_id = p_runtime_id
    and routine_id not in (
      select item->>'routine_id'
      from jsonb_array_elements(p_routines) as item
      where item->>'routine_id' is not null
    );

  -- Description intentionally remains absent from both INSERT and UPDATE:
  -- only the owner/operator/registrar metadata RPC may author that field.
  insert into public.runtime_agent_routines (
    runtime_id, organization_id, user_id, routine_id, name, schedule_kind,
    schedule_display, enabled, delivery_target, next_run_at, last_run_at,
    last_run_ok, synced_at, updated_at
  )
  select
    p_runtime_id, target_org, target_user,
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
  on conflict (runtime_id, routine_id) do update set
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

create or replace function private.can_read_runtime_routines(target_runtime_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.runtime_instances as runtime
    where runtime.id = target_runtime_id
      and (
        ((select private.is_org_member(runtime.organization_id))
          and (select private.can_access_runtime(runtime.id, runtime.organization_id, auth.uid(), runtime.workspace_mode)))
        or (select private.registrar_serves_runtime(runtime.id))
      )
  );
$$;

revoke all on function private.can_read_runtime_routines(uuid) from public, anon;
grant execute on function private.can_read_runtime_routines(uuid) to authenticated;

create policy "workspace members view shared company routines"
on public.runtime_agent_routines for select to authenticated
using (
  user_id is null
  and (select private.can_read_runtime_routines(runtime_id))
);

-- Reading a shared workspace does not imply permission to edit its metadata.
-- The setter keeps its existing owner/operator/registrar authorization.
create or replace function public.list_runtime_routines(target_runtime_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not (select private.can_read_runtime_routines(target_runtime_id)) then
    raise insufficient_privilege using message = 'You cannot view this runtime''s routines.';
  end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'routine_id', routine.routine_id,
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
    where routine.runtime_id = target_runtime_id
  );
end;
$$;

revoke all on function public.sync_runtime_agent_routines(uuid, jsonb) from public, anon;
revoke all on function public.list_runtime_routines(uuid) from public, anon;
grant execute on function public.sync_runtime_agent_routines(uuid, jsonb) to authenticated;
grant execute on function public.list_runtime_routines(uuid) to authenticated;
