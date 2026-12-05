-- Routine descriptions are owner-authored Hub metadata, not executable cron
-- prompts. The scheduler snapshot's explicit INSERT / ON CONFLICT column lists
-- intentionally omit this field, preserving edits on every worker sync.
alter table public.runtime_agent_routines
  add column description text not null default ''
  check (char_length(description) <= 600);

comment on column public.runtime_agent_routines.description is
  'Owner-authored description, independent of the scheduler prompt. Preserved by snapshot sync.';

grant select (description) on public.runtime_agent_routines to authenticated;

create or replace function private.can_manage_runtime_routine_description(target_runtime_id uuid)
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
        (runtime.workspace_mode = 'personal'
          and runtime.user_id = (select auth.uid())
          and (select private.is_org_member(runtime.organization_id)))
        or (runtime.workspace_mode = 'company'
          and (select private.can_manage_company_brain(runtime.organization_id)))
        or (select private.registrar_serves_runtime(runtime.id))
      )
  );
$$;

revoke all on function private.can_manage_runtime_routine_description(uuid) from public, anon;
grant execute on function private.can_manage_runtime_routine_description(uuid) to authenticated;

create or replace function public.list_runtime_routines(target_runtime_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not (select private.can_manage_runtime_routine_description(target_runtime_id)) then
    raise insufficient_privilege using message = 'You cannot manage this runtime''s routine descriptions.';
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

create or replace function public.set_runtime_routine_description(
  target_runtime_id uuid,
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
  if not (select private.can_manage_runtime_routine_description(target_runtime_id)) then
    raise insufficient_privilege using message = 'You cannot manage this runtime''s routine descriptions.';
  end if;
  if target_routine_id is null or target_routine_id !~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'
    or target_description is null or char_length(target_description) > 600 then
    raise invalid_parameter_value using message = 'Provide a valid routine and a description of at most 600 characters.';
  end if;

  update public.runtime_agent_routines as routine
    set description = target_description, updated_at = now()
    where routine.runtime_id = target_runtime_id and routine.routine_id = target_routine_id
    returning jsonb_build_object('routine_id', routine.routine_id, 'name', routine.name, 'description', routine.description)
    into saved;
  if saved is null then
    raise no_data_found using message = 'This routine is not available. Refresh schedules before retrying.';
  end if;
  return saved;
end;
$$;

revoke all on function public.list_runtime_routines(uuid) from public, anon;
revoke all on function public.set_runtime_routine_description(uuid, text, text) from public, anon;
grant execute on function public.list_runtime_routines(uuid) to authenticated;
grant execute on function public.set_runtime_routine_description(uuid, text, text) to authenticated;
