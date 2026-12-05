-- Run history: mirror each Kanban task's execution attempts (task_runs inside
-- the runtime's board) next to the task mirror. `hermes kanban show --json`
-- exposes them; the worker syncs per task through the definer RPC below. The
-- composite FK onto the task mirror prunes run rows automatically when the
-- task disappears from the board.
--
-- This is also the honest source for the task mirror's dormant
-- consecutive_failures / last_failure_error columns (the list serialiser never
-- emits them): the RPC derives both from the trailing failed runs on every
-- sync, so the board's failure UI lights up with no UI change.

create table public.runtime_agent_task_runs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  task_id text not null check (length(task_id) between 1 and 128),
  run_ref integer not null check (run_ref >= 0),
  profile text check (profile is null or length(profile) <= 128),
  status text not null check (length(status) between 1 and 40),
  outcome text check (outcome is null or length(outcome) <= 40),
  error text check (error is null or length(error) <= 2000),
  -- Stripped by the worker for personal-workspace runtimes, matching the task
  -- mirror's result column: run summaries are model prose about private work.
  summary text check (summary is null or length(summary) <= 8000),
  started_at timestamptz,
  finished_at timestamptz,
  synced_at timestamptz not null default now(),
  unique (runtime_id, task_id, run_ref),
  foreign key (runtime_id, task_id)
    references public.runtime_agent_tasks (runtime_id, task_id) on delete cascade
);

create index runtime_agent_task_runs_task_idx
  on public.runtime_agent_task_runs (runtime_id, task_id, run_ref desc);

alter table public.runtime_agent_task_runs enable row level security;

-- Same visibility rule as the task mirror: you can see a runtime's runs
-- exactly when you can see the runtime.
create policy "owners read runs for their runtime"
on public.runtime_agent_task_runs
for select to authenticated
using (
  (select private.is_org_member(organization_id))
  and exists (
    select 1
    from public.runtime_instances as instance
    where instance.id = runtime_agent_task_runs.runtime_id
  )
);

revoke all on public.runtime_agent_task_runs from public, anon, authenticated;
grant select on public.runtime_agent_task_runs to authenticated;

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
      error, summary, started_at, finished_at, synced_at
    ) values (
      target_organization_id, target_runtime_id, target_task_id, run_ref,
      left(run->>'profile', 128), coalesce(left(run->>'status', 40), 'unknown'),
      left(run->>'outcome', 40), left(run->>'error', 2000),
      left(run->>'summary', 8000),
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
