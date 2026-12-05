-- Mirror the Hermes Kanban board into the Hub.
--
-- Why a new table rather than `public.agent_runs`: that table has existed since
-- the initial schema with select-only grants and has never received a single
-- INSERT, and its foreign keys point at `public.tasks` and `public.agents` —
-- legacy tables the current `agent_definitions` model does not use. It cannot be
-- pointed at Kanban without rewriting its identity.
--
-- Why mirror at all: Kanban is a durable SQLite board inside each runtime home,
-- and it is already running in production (`kanban.dispatch_in_gateway: true`,
-- 60s dispatcher, verified on the pilot 2026-08-06). It is the only place agent
-- execution is recorded. But it has no HTTP read surface in a headless runtime —
-- `/api/plugins/kanban/board` returns 404 because the Kanban API ships with the
-- desktop app. The runtime worker already has docker access and
-- `hermes kanban list --json` works, so the worker syncs the board here and the
-- Hub queries Postgres like it does for everything else.
--
-- Columns follow `hermes_cli/kanban_db.py` at hermes-agent@1be70d6. `task_id` is
-- Kanban's own TEXT id (e.g. `t_ab12cd`), not a uuid.

create table public.runtime_agent_tasks (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  task_id text not null check (length(task_id) between 1 and 128),
  -- Kanban's `assignee` is a profile name. Agents are not profiles yet, so this
  -- is currently the agent slug; it becomes the profile name unchanged.
  assignee text check (assignee is null or length(assignee) <= 128),
  title text not null check (length(title) between 1 and 500),
  -- `scheduled` is absent from the published docs but reported by
  -- `hermes kanban stats` on the live runtime.
  status text not null check (status in (
    'triage', 'todo', 'scheduled', 'ready', 'running', 'done', 'blocked', 'archived'
  )),
  block_kind text check (block_kind is null or block_kind in (
    'needs_input', 'capability', 'transient', 'dependency'
  )),
  priority integer not null default 0,
  consecutive_failures integer not null default 0 check (consecutive_failures >= 0),
  last_failure_error text check (last_failure_error is null or length(last_failure_error) <= 2000),
  result text check (result is null or length(result) <= 8000),
  task_created_at timestamptz,
  started_at timestamptz,
  completed_at timestamptz,
  last_heartbeat_at timestamptz,
  synced_at timestamptz not null default now(),
  unique (runtime_id, task_id)
);

create index runtime_agent_tasks_owner_idx
  on public.runtime_agent_tasks (runtime_id, status, task_created_at desc);
create index runtime_agent_tasks_assignee_idx
  on public.runtime_agent_tasks (runtime_id, assignee)
  where assignee is not null;

alter table public.runtime_agent_tasks enable row level security;

-- Readers: you can see a runtime's tasks exactly when you can see the runtime.
-- The EXISTS is evaluated with the caller's own RLS applied to
-- `runtime_instances`, so this policy inherits that table's ownership rules
-- instead of restating them and drifting from them later.
create policy "owners read tasks for their runtime"
on public.runtime_agent_tasks
for select to authenticated
using (
  (select private.is_org_member(organization_id))
  and exists (
    select 1
    from public.runtime_instances as instance
    where instance.id = runtime_agent_tasks.runtime_id
  )
);

create policy "assigned workers read tasks for their runtimes"
on public.runtime_agent_tasks
for select to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)));

revoke all on public.runtime_agent_tasks from public, anon, authenticated;
grant select (
  id, organization_id, runtime_id, task_id, assignee, title, status, block_kind,
  priority, consecutive_failures, last_failure_error, result,
  task_created_at, started_at, completed_at, last_heartbeat_at, synced_at
) on public.runtime_agent_tasks to authenticated;

-- Writes go through this function only. The worker never holds INSERT/UPDATE on
-- the table itself, so a compromised worker session cannot write rows for a
-- runtime it does not serve — the check is inside the definer, not in a grant.
create or replace function public.sync_runtime_agent_tasks(
  target_runtime_id uuid,
  target_tasks jsonb
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_organization_id uuid;
  seen_ids text[];
  written integer;
begin
  if not (select private.runtime_worker_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This worker does not serve that runtime.';
  end if;
  if jsonb_typeof(target_tasks) <> 'array' then
    raise check_violation using message = 'Tasks must be a JSON array.';
  end if;
  -- A board that grew past this is a bug upstream, not something to mirror.
  if jsonb_array_length(target_tasks) > 2000 then
    raise check_violation using message = 'Too many tasks in one sync.';
  end if;

  select instance.organization_id into target_organization_id
  from public.runtime_instances as instance
  where instance.id = target_runtime_id;
  if target_organization_id is null then
    raise object_not_in_prerequisite_state using message = 'Unknown runtime.';
  end if;

  with incoming as (
    select
      entry->>'task_id'                                            as task_id,
      nullif(entry->>'assignee', '')                               as assignee,
      entry->>'title'                                              as title,
      entry->>'status'                                             as status,
      nullif(entry->>'block_kind', '')                             as block_kind,
      coalesce((entry->>'priority')::integer, 0)                   as priority,
      coalesce((entry->>'consecutive_failures')::integer, 0)       as consecutive_failures,
      nullif(entry->>'last_failure_error', '')                     as last_failure_error,
      nullif(entry->>'result', '')                                 as result,
      (entry->>'task_created_at')::timestamptz                     as task_created_at,
      (entry->>'started_at')::timestamptz                          as started_at,
      (entry->>'completed_at')::timestamptz                        as completed_at,
      (entry->>'last_heartbeat_at')::timestamptz                   as last_heartbeat_at
    from jsonb_array_elements(target_tasks) as entry
  ), written_rows as (
    insert into public.runtime_agent_tasks (
      organization_id, runtime_id, task_id, assignee, title, status, block_kind,
      priority, consecutive_failures, last_failure_error, result,
      task_created_at, started_at, completed_at, last_heartbeat_at, synced_at
    )
    select
      target_organization_id, target_runtime_id, incoming.task_id, incoming.assignee,
      left(incoming.title, 500), incoming.status, incoming.block_kind,
      incoming.priority, incoming.consecutive_failures,
      left(incoming.last_failure_error, 2000), left(incoming.result, 8000),
      incoming.task_created_at, incoming.started_at, incoming.completed_at,
      incoming.last_heartbeat_at, now()
    from incoming
    where incoming.task_id is not null and incoming.title is not null and incoming.status is not null
    on conflict (runtime_id, task_id) do update set
      assignee = excluded.assignee,
      title = excluded.title,
      status = excluded.status,
      block_kind = excluded.block_kind,
      priority = excluded.priority,
      consecutive_failures = excluded.consecutive_failures,
      last_failure_error = excluded.last_failure_error,
      result = excluded.result,
      task_created_at = excluded.task_created_at,
      started_at = excluded.started_at,
      completed_at = excluded.completed_at,
      last_heartbeat_at = excluded.last_heartbeat_at,
      synced_at = now()
    returning task_id
  )
  select array_agg(task_id), count(*)::integer into seen_ids, written from written_rows;

  -- Tasks deleted or hard-archived in Kanban must not linger in the mirror.
  delete from public.runtime_agent_tasks
  where runtime_id = target_runtime_id
    and task_id <> all(coalesce(seen_ids, array[]::text[]));

  return coalesce(written, 0);
end;
$$;

revoke all on function public.sync_runtime_agent_tasks(uuid, jsonb) from public, anon;
grant execute on function public.sync_runtime_agent_tasks(uuid, jsonb) to authenticated;
