-- Routines mirror: the runtime's own cron scheduler is the source of truth.
-- The Runtime Worker reads `hermes cron list --json` per container and pushes a
-- normalized snapshot through sync_runtime_agent_routines; the Hub only reads it.
-- Privacy boundary: routine names and schedule displays are the scheduler's own
-- metadata (a cron label and its expression), never conversation content or
-- titles -- no message body ever lands in this table.
create table public.runtime_agent_routines (
  id uuid primary key default gen_random_uuid(),
  runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  routine_id text not null check (routine_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  name text not null check (char_length(name) <= 200),
  schedule_kind text not null default 'cron' check (schedule_kind in ('cron', 'interval')),
  schedule_display text not null default '' check (char_length(schedule_display) <= 200),
  enabled boolean not null default true,
  delivery_target text check (delivery_target is null or char_length(delivery_target) <= 200),
  next_run_at timestamptz,
  last_run_at timestamptz,
  last_run_ok boolean,
  synced_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (runtime_id, routine_id)
);

create index runtime_agent_routines_owner_idx
  on public.runtime_agent_routines (user_id, runtime_id);

create index runtime_agent_routines_org_idx
  on public.runtime_agent_routines (organization_id);

-- Full-snapshot reconcile from the container. Runs as SECURITY DEFINER so the
-- worker never needs direct write grants on the table; every write is gated by
-- the same runtime_worker_serves_runtime guard the job tables use.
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

  select runtime.organization_id, runtime.user_id
    into target_org, target_user
  from public.runtime_instances as runtime
  where runtime.id = p_runtime_id;

  if target_org is null or target_user is null then
    raise object_not_in_prerequisite_state using message = 'Runtime instance is not registered.';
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
$$;

revoke all on function public.sync_runtime_agent_routines(uuid, jsonb) from public, anon;
grant execute on function public.sync_runtime_agent_routines(uuid, jsonb) to authenticated;

alter table public.runtime_agent_routines enable row level security;

create policy "owners view their agent routines" on public.runtime_agent_routines
for select to authenticated
using (
  user_id = (select auth.uid())
  and (select private.is_org_member(organization_id))
);

create policy "runtime workers view agent routines" on public.runtime_agent_routines
for select to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)));

-- Writes flow only through the SECURITY DEFINER RPC above; no direct DML grants.
revoke all on public.runtime_agent_routines from public, anon, authenticated;
grant select (
  id, runtime_id, organization_id, user_id, routine_id, name, schedule_kind,
  schedule_display, enabled, delivery_target, next_run_at, last_run_at,
  last_run_ok, synced_at, created_at, updated_at
) on public.runtime_agent_routines to authenticated;
