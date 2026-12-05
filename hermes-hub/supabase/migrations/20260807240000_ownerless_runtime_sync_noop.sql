-- A shared company runtime has no owner, and that is not an error.
--
-- sync_runtime_agent_routines and sync_runtime_agent_profile_state both bail
-- with `object_not_in_prerequisite_state` / "Runtime instance is not
-- registered." when the runtime's user_id is null. But runtime_instances rows
-- for company runtimes carry user_id = NULL *by design* — the runtime is very
-- much registered, it just belongs to the org rather than to a person. The
-- guard conflates two different states and reports the wrong one.
--
-- Live effect on the pilot (2026-08-07): every tick, AgentMemorySync and
-- RoutinesSync called these RPCs for the company runtime, got a 500, recorded
-- a failure, suspended the runtime, un-suspended, and failed again — forever.
-- ROUND3's L9 fix added a worker-side `workspace_mode != "personal"` skip, but
-- runtime-targets.json on the pilot predates provision-employee-runtimes.py
-- writing that field and RuntimeTarget defaults it to "personal", so the guard
-- never fired. The targets file has been backfilled, but the RPC must not
-- depend on a host-side JSON file being current to avoid a crash loop.
--
-- Both tables are owner-scoped (user_id is NOT NULL, and every RLS policy
-- reads it), so there is genuinely nothing to store for an ownerless runtime.
-- Return quietly instead — while STILL raising when the runtime row does not
-- exist at all, which is the case the original message actually described.

create or replace function public.sync_runtime_agent_routines(
  p_runtime_id uuid,
  p_routines jsonb
)
returns void
language plpgsql
security definer
set search_path to ''
as $function$
declare
  target_org uuid;
  target_user uuid;
  runtime_exists boolean;
begin
  if not (select private.runtime_worker_serves_runtime(p_runtime_id)) then
    raise insufficient_privilege using message = 'A Runtime Worker can only sync routines for its own runtime.';
  end if;
  if jsonb_typeof(p_routines) <> 'array' then
    raise invalid_parameter_value using message = 'Routines snapshot must be a JSON array.';
  end if;
  if jsonb_array_length(p_routines) > 500 then
    raise invalid_parameter_value using message = 'Too many routines in one snapshot.';
  end if;

  select true, runtime.organization_id, runtime.user_id
    into runtime_exists, target_org, target_user
  from public.runtime_instances as runtime
  where runtime.id = p_runtime_id;

  if not coalesce(runtime_exists, false) then
    raise object_not_in_prerequisite_state using message = 'Runtime instance is not registered.';
  end if;
  -- Registered but ownerless (shared company runtime): nothing to mirror into
  -- an owner-scoped table. Not an error — just no work.
  if target_org is null or target_user is null then
    return;
  end if;

  -- The container is the source of truth: routines absent from this snapshot
  -- were deleted inside the runtime and must not linger in the Hub.
  delete from public.runtime_agent_routines
  where runtime_id = p_runtime_id
    and routine_id not in (
      select item->>'routine_id'
      from jsonb_array_elements(p_routines) as item
      where item->>'routine_id' is not null
    );

  insert into public.runtime_agent_routines (
    runtime_id, organization_id, user_id, routine_id, name, schedule_kind,
    schedule_display, enabled, delivery_target, next_run_at, last_run_at,
    last_run_ok, synced_at, updated_at
  )
  select
    p_runtime_id,
    target_org,
    target_user,
    item->>'routine_id',
    coalesce(nullif(item->>'name', ''), item->>'routine_id'),
    coalesce(nullif(item->>'schedule_kind', ''), 'cron'),
    coalesce(item->>'schedule_display', ''),
    coalesce((item->>'enabled')::boolean, true),
    nullif(item->>'delivery_target', ''),
    nullif(item->>'next_run_at', '')::timestamptz,
    nullif(item->>'last_run_at', '')::timestamptz,
    case
      when item ? 'last_run_ok' and item->>'last_run_ok' is not null
        then (item->>'last_run_ok')::boolean
    end,
    now(),
    now()
  from jsonb_array_elements(p_routines) as item
  where item->>'routine_id' ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'
    and coalesce(nullif(item->>'schedule_kind', ''), 'cron') in ('cron', 'interval')
  on conflict (runtime_id, routine_id) do update set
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
$function$;

create or replace function public.sync_runtime_agent_profile_state(
  p_runtime_id uuid,
  p_profiles jsonb
)
returns void
language plpgsql
security definer
set search_path to ''
as $function$
declare
  target_org uuid;
  target_user uuid;
  runtime_exists boolean;
begin
  if not (select private.runtime_worker_serves_runtime(p_runtime_id)) then
    raise insufficient_privilege using message = 'A Runtime Worker can only sync profile state for its own runtime.';
  end if;
  if jsonb_typeof(p_profiles) <> 'array' then
    raise invalid_parameter_value using message = 'Profile snapshot must be a JSON array.';
  end if;
  if jsonb_array_length(p_profiles) > 50 then
    raise invalid_parameter_value using message = 'Too many profiles in one snapshot.';
  end if;

  select true, runtime.organization_id, runtime.user_id
    into runtime_exists, target_org, target_user
  from public.runtime_instances as runtime
  where runtime.id = p_runtime_id;

  if not coalesce(runtime_exists, false) then
    raise object_not_in_prerequisite_state using message = 'Runtime instance is not registered.';
  end if;
  if target_org is null or target_user is null then
    return;
  end if;

  -- The container is the source of truth: a profile deleted inside the runtime
  -- must not leave stale memory lingering in the Hub.
  delete from public.runtime_agent_profile_state
  where runtime_id = p_runtime_id
    and profile not in (
      select item->>'profile'
      from jsonb_array_elements(p_profiles) as item
      where item->>'profile' is not null
    );

  insert into public.runtime_agent_profile_state (
    runtime_id, organization_id, user_id, profile, model, toolsets,
    memory_content, user_content, memory_chars, user_chars,
    memory_char_limit, user_char_limit, curator, synced_at, updated_at
  )
  select
    p_runtime_id,
    target_org,
    target_user,
    item->>'profile',
    left(nullif(item->>'model', ''), 128),
    case when jsonb_typeof(item->'toolsets') = 'array' then item->'toolsets' else '[]'::jsonb end,
    left(coalesce(item->>'memory_content', ''), 20000),
    left(coalesce(item->>'user_content', ''), 20000),
    greatest(coalesce((item->>'memory_chars')::integer, 0), 0),
    greatest(coalesce((item->>'user_chars')::integer, 0), 0),
    nullif(item->>'memory_char_limit', '')::integer,
    nullif(item->>'user_char_limit', '')::integer,
    case when jsonb_typeof(item->'curator') = 'object' then item->'curator' else '{}'::jsonb end,
    now(),
    now()
  from jsonb_array_elements(p_profiles) as item
  where item->>'profile' ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$'
  on conflict (runtime_id, profile) do update set
    model = excluded.model,
    toolsets = excluded.toolsets,
    memory_content = excluded.memory_content,
    user_content = excluded.user_content,
    memory_chars = excluded.memory_chars,
    user_chars = excluded.user_chars,
    memory_char_limit = excluded.memory_char_limit,
    user_char_limit = excluded.user_char_limit,
    curator = excluded.curator,
    synced_at = excluded.synced_at,
    updated_at = excluded.updated_at;
end;
$function$;
