-- Task detail mirror: comments, events, worker-log tail, and the board's
-- assignee roster, all sourced from `hermes kanban show --json` / `assignees
-- --json` inside each runtime. Siblings to runtime_agent_task_runs: the drawer
-- opens a card and sees *why* it moved (event stream), *what* the agents said
-- (comment thread), and *where* a running worker is (log tail) without the Hub
-- ever reaching into the container.
--
-- Privacy follows the runs mirror's existing rule: comments and events are
-- short, structured, and owner-scoped by RLS; log tails are raw model prose and
-- the worker strips them for personal workspaces before they reach this table.

create table public.runtime_agent_task_comments (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  task_id text not null check (length(task_id) between 1 and 128),
  author text check (author is null or length(author) <= 128),
  body text not null check (length(body) <= 8000),
  created_at timestamptz,
  synced_at timestamptz not null default now(),
  foreign key (runtime_id, task_id)
    references public.runtime_agent_tasks (runtime_id, task_id) on delete cascade
);

create index runtime_agent_task_comments_task_idx
  on public.runtime_agent_task_comments (runtime_id, task_id, created_at);

create table public.runtime_agent_task_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  task_id text not null check (length(task_id) between 1 and 128),
  kind text not null check (length(kind) between 1 and 64),
  -- Bounded by the worker before it leaves the container (per-event cap).
  payload jsonb not null default '{}'::jsonb,
  run_id integer,
  created_at timestamptz,
  synced_at timestamptz not null default now(),
  foreign key (runtime_id, task_id)
    references public.runtime_agent_tasks (runtime_id, task_id) on delete cascade
);

create index runtime_agent_task_events_task_idx
  on public.runtime_agent_task_events (runtime_id, task_id, created_at);

-- The board's assignee roster per runtime (`hermes kanban assignees --json`),
-- so the create/reassign pickers offer profiles that actually exist instead of
-- free-text guesses. Counts mirror the CLI's per-status tally.
create table public.runtime_kanban_assignees (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  name text not null check (length(name) between 1 and 128),
  counts jsonb not null default '{}'::jsonb,
  synced_at timestamptz not null default now(),
  unique (runtime_id, name)
);

create index runtime_kanban_assignees_runtime_idx
  on public.runtime_kanban_assignees (runtime_id, name);

-- Raw worker-log tail for running cards (personal workspaces stay null; the
-- worker never sends prose for them).
alter table public.runtime_agent_tasks
  add column log_tail text
  check (log_tail is null or length(log_tail) <= 12000);

-- Structured handoff metadata (changed_files / verification / decisions) rides
-- on the closing run; mirror it for the drawer's run history.
alter table public.runtime_agent_task_runs
  add column metadata jsonb;

alter table public.runtime_agent_task_comments enable row level security;
alter table public.runtime_agent_task_events enable row level security;
alter table public.runtime_kanban_assignees enable row level security;

create policy "owners and assigned workers read task comments"
on public.runtime_agent_task_comments
for select to authenticated
using (
  (( select private.is_org_member(runtime_agent_task_comments.organization_id) ) and (exists ( select 1
   from public.runtime_instances instance
  where (instance.id = runtime_agent_task_comments.runtime_id))))
  or ( select private.runtime_worker_serves_runtime(runtime_agent_task_comments.runtime_id) )
);

create policy "owners and assigned workers read task events"
on public.runtime_agent_task_events
for select to authenticated
using (
  (( select private.is_org_member(runtime_agent_task_events.organization_id) ) and (exists ( select 1
   from public.runtime_instances instance
  where (instance.id = runtime_agent_task_events.runtime_id))))
  or ( select private.runtime_worker_serves_runtime(runtime_agent_task_events.runtime_id) )
);

create policy "owners and assigned workers read kanban assignees"
on public.runtime_kanban_assignees
for select to authenticated
using (
  (( select private.is_org_member(runtime_kanban_assignees.organization_id) ) and (exists ( select 1
   from public.runtime_instances instance
  where (instance.id = runtime_kanban_assignees.runtime_id))))
  or ( select private.runtime_worker_serves_runtime(runtime_kanban_assignees.runtime_id) )
);

revoke all on public.runtime_agent_task_comments from public, anon, authenticated;
revoke all on public.runtime_agent_task_events from public, anon, authenticated;
revoke all on public.runtime_kanban_assignees from public, anon, authenticated;
grant select on public.runtime_agent_task_comments to authenticated;
grant select on public.runtime_agent_task_events to authenticated;
grant select on public.runtime_kanban_assignees to authenticated;
grant select (log_tail) on public.runtime_agent_tasks to authenticated;

-- Full-replace per task: the container's event/comment streams are append-only,
-- so the incoming snapshot is authoritative and stale rows just disappear.
create or replace function public.sync_runtime_agent_task_extras(
  target_runtime_id uuid,
  target_task_id text,
  target_comments jsonb,
  target_events jsonb,
  target_log_tail text default null
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_organization_id uuid;
  comment_row jsonb;
  event_row jsonb;
  written integer := 0;
begin
  if not (select private.runtime_worker_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This worker does not serve that runtime.';
  end if;
  if target_task_id is null or length(target_task_id) not between 1 and 128 then
    raise check_violation using message = 'Invalid task id.';
  end if;
  if jsonb_typeof(target_comments) <> 'array' or jsonb_array_length(target_comments) > 500 then
    raise check_violation using message = 'Invalid comments payload.';
  end if;
  if jsonb_typeof(target_events) <> 'array' or jsonb_array_length(target_events) > 500 then
    raise check_violation using message = 'Invalid events payload.';
  end if;

  select organization_id into target_organization_id
  from public.runtime_instances where id = target_runtime_id;
  if target_organization_id is null then
    raise object_not_in_prerequisite_state using message = 'Unknown runtime.';
  end if;

  delete from public.runtime_agent_task_comments
  where runtime_id = target_runtime_id and task_id = target_task_id;
  for comment_row in select * from jsonb_array_elements(target_comments) loop
    if jsonb_typeof(comment_row) <> 'object' then
      continue;
    end if;
    if coalesce(length(comment_row->>'body'), 0) = 0 then
      continue;
    end if;
    insert into public.runtime_agent_task_comments (
      organization_id, runtime_id, task_id, author, body, created_at, synced_at
    ) values (
      target_organization_id, target_runtime_id, target_task_id,
      left(comment_row->>'author', 128), left(comment_row->>'body', 8000),
      case
        when comment_row->>'created_at' ~ '^\d+$'
          then to_timestamp((comment_row->>'created_at')::bigint)
        when comment_row->>'created_at' ~ '^\d{4}-\d{2}-\d{2}T'
          then (comment_row->>'created_at')::timestamptz
      end,
      now()
    );
    written := written + 1;
  end loop;

  delete from public.runtime_agent_task_events
  where runtime_id = target_runtime_id and task_id = target_task_id;
  for event_row in select * from jsonb_array_elements(target_events) loop
    if jsonb_typeof(event_row) <> 'object' then
      continue;
    end if;
    if coalesce(length(event_row->>'kind'), 0) = 0 then
      continue;
    end if;
    -- Payload arrives worker-bounded (per-event cap); store it verbatim.
    insert into public.runtime_agent_task_events (
      organization_id, runtime_id, task_id, kind, payload, run_id, created_at, synced_at
    ) values (
      target_organization_id, target_runtime_id, target_task_id,
      left(event_row->>'kind', 64),
      case when jsonb_typeof(event_row->'payload') = 'object'
        then event_row->'payload' else '{}'::jsonb end,
      case when (event_row->>'run_id') ~ '^\d+$'
        then (event_row->>'run_id')::integer end,
      case
        when event_row->>'created_at' ~ '^\d+$'
          then to_timestamp((event_row->>'created_at')::bigint)
        when event_row->>'created_at' ~ '^\d{4}-\d{2}-\d{2}T'
          then (event_row->>'created_at')::timestamptz
      end,
      now()
    );
    written := written + 1;
  end loop;

  if target_log_tail is not null and length(target_log_tail) > 0 then
    update public.runtime_agent_tasks
    set log_tail = left(target_log_tail, 12000),
        synced_at = now()
    where runtime_id = target_runtime_id and task_id = target_task_id;
  end if;

  return written;
end;
$$;

-- Full-snapshot replace of the assignee roster per runtime.
create or replace function public.sync_runtime_kanban_assignees(
  target_runtime_id uuid,
  target_assignees jsonb
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_organization_id uuid;
  assignee_row jsonb;
  written integer := 0;
begin
  if not (select private.runtime_worker_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This worker does not serve that runtime.';
  end if;
  if jsonb_typeof(target_assignees) <> 'array' or jsonb_array_length(target_assignees) > 500 then
    raise check_violation using message = 'Invalid assignees payload.';
  end if;

  select organization_id into target_organization_id
  from public.runtime_instances where id = target_runtime_id;
  if target_organization_id is null then
    raise object_not_in_prerequisite_state using message = 'Unknown runtime.';
  end if;

  delete from public.runtime_kanban_assignees
  where runtime_id = target_runtime_id;
  for assignee_row in select * from jsonb_array_elements(target_assignees) loop
    if jsonb_typeof(assignee_row) <> 'object' then
      continue;
    end if;
    if coalesce(length(assignee_row->>'name'), 0) = 0 then
      continue;
    end if;
    insert into public.runtime_kanban_assignees (
      organization_id, runtime_id, name, counts, synced_at
    ) values (
      target_organization_id, target_runtime_id, left(assignee_row->>'name', 128),
      case when jsonb_typeof(assignee_row->'counts') = 'object'
        then assignee_row->'counts' else '{}'::jsonb end,
      now()
    );
    written := written + 1;
  end loop;
  return written;
end;
$$;

revoke all on function public.sync_runtime_agent_task_extras(uuid, text, jsonb, jsonb, text) from public, anon;
revoke all on function public.sync_runtime_kanban_assignees(uuid, jsonb) from public, anon;
grant execute on function public.sync_runtime_agent_task_extras(uuid, text, jsonb, jsonb, text) to authenticated;
grant execute on function public.sync_runtime_kanban_assignees(uuid, jsonb) to authenticated;

-- The runs mirror learns structured handoff metadata (changed_files /
-- verification / decisions) alongside the summary. Replace the earlier
-- definer so existing deploy history keeps working unchanged.
create or replace function public.sync_runtime_agent_task_runs(
  target_runtime_id uuid,
  target_task_id text,
  target_runs jsonb
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_organization_id uuid;
  run jsonb;
  run_ref integer;
  seen integer[] := '{}';
  written integer := 0;
  trailing_failures integer := 0;
  latest_error text := null;
  counting boolean := true;
begin
  if not (select private.runtime_worker_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This worker does not serve that runtime.';
  end if;
  if target_task_id is null or length(target_task_id) not between 1 and 128 then
    raise check_violation using message = 'Invalid task id.';
  end if;
  if jsonb_typeof(target_runs) <> 'array' or jsonb_array_length(target_runs) > 100 then
    raise check_violation using message = 'Invalid run payload.';
  end if;

  select organization_id into target_organization_id
  from public.runtime_instances where id = target_runtime_id;
  if target_organization_id is null then
    raise object_not_in_prerequisite_state using message = 'Unknown runtime.';
  end if;

  for run in select * from jsonb_array_elements(target_runs) loop
    if jsonb_typeof(run) <> 'object' then
      continue;
    end if;
    run_ref := (run->>'run_ref')::integer;
    if run_ref is null or run_ref < 0 then
      continue;
    end if;
    insert into public.runtime_agent_task_runs (
      organization_id, runtime_id, task_id, run_ref, profile, status, outcome,
      error, summary, metadata, started_at, finished_at, synced_at
    ) values (
      target_organization_id, target_runtime_id, target_task_id, run_ref,
      left(run->>'profile', 128), coalesce(left(run->>'status', 40), 'unknown'),
      left(run->>'outcome', 40), left(run->>'error', 2000),
      left(run->>'summary', 8000),
      case when jsonb_typeof(run->'metadata') = 'object' then run->'metadata' end,
      case when run->>'started_at' ~ '^\d+$'
        then to_timestamp((run->>'started_at')::bigint) end,
      case when run->>'finished_at' ~ '^\d+$'
        then to_timestamp((run->>'finished_at')::bigint) end,
      now()
    )
    on conflict (runtime_id, task_id, run_ref) do update set
      profile = excluded.profile,
      status = excluded.status,
      outcome = excluded.outcome,
      error = excluded.error,
      summary = excluded.summary,
      metadata = excluded.metadata,
      started_at = excluded.started_at,
      finished_at = excluded.finished_at,
      synced_at = now();
    seen := seen || run_ref;
    written := written + 1;
  end loop;

  delete from public.runtime_agent_task_runs
  where runtime_id = target_runtime_id
    and task_id = target_task_id
    and not (run_ref = any(seen));

  -- Trailing failed attempts, newest first, stopping at the first success.
  for run in
    select value from jsonb_array_elements(target_runs)
    order by (value->>'run_ref')::integer desc nulls last
  loop
    if not counting then
      exit;
    end if;
    if coalesce(run->>'outcome', '') in ('failed', 'error', 'cancelled') then
      trailing_failures := trailing_failures + 1;
      if latest_error is null then
        latest_error := left(coalesce(run->>'error', run->>'outcome'), 2000);
      end if;
    elsif run->>'outcome' is not null and run->>'outcome' <> '' then
      counting := false;
    end if;
  end loop;

  update public.runtime_agent_tasks
  set consecutive_failures = trailing_failures,
      last_failure_error = case when trailing_failures > 0 then latest_error end
  where runtime_id = target_runtime_id
    and task_id = target_task_id
    and (consecutive_failures is distinct from trailing_failures
         or last_failure_error is distinct from
            case when trailing_failures > 0 then latest_error end);

  return written;
end;
$$;

revoke all on function public.sync_runtime_agent_task_runs(uuid, text, jsonb) from public, anon;
grant execute on function public.sync_runtime_agent_task_runs(uuid, text, jsonb) to authenticated;
