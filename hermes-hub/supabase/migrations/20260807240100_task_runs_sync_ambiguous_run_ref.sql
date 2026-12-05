-- sync_runtime_agent_task_runs: 42702 "column reference run_ref is ambiguous".
--
-- The loop variable is declared `run_ref integer`, which collides with
-- runtime_agent_task_runs.run_ref in two places:
--   * the INSERT's VALUES list, where the insert target list puts the column
--     name in scope, and
--   * the DELETE's `not (run_ref = any(seen))`, where the column is what was
--     meant but the variable is equally visible.
-- plpgsql resolves neither and raises at RUNTIME, so the function definition
-- applied cleanly and every call 400s. Effect on the pilot: task run history
-- stopped mirroring entirely from 2026-08-07 01:31 onward — silently, because
-- KanbanSync deliberately swallows this ("history never fails the board") and
-- only prints task_runs_sync_failed.
--
-- Same trap, same fix as the earlier occurrence in this schema: name loop
-- variables current_* so they can never shadow a column. The DELETE's bare
-- `run_ref` is left alone on purpose — with the variable renamed it now
-- unambiguously means the column, which is what that predicate always wanted.
--
-- Body is otherwise byte-for-byte the deployed definition.

create or replace function public.sync_runtime_agent_task_runs(
  target_runtime_id uuid,
  target_task_id text,
  target_runs jsonb,
  target_block_kind text default null::text,
  target_block_reason text default null::text
)
returns integer
language plpgsql
security definer
set search_path to ''
as $function$
declare
  target_organization_id uuid;
  run jsonb;
  current_run_ref integer;
  seen integer[] := '{}';
  written integer := 0;
  trailing_failures integer := 0;
  latest_error text := null;
  counting boolean := true;
  clean_block_kind text;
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
    current_run_ref := (run->>'run_ref')::integer;
    if current_run_ref is null or current_run_ref < 0 then
      continue;
    end if;
    insert into public.runtime_agent_task_runs (
      organization_id, runtime_id, task_id, run_ref, profile, status, outcome,
      error, summary, started_at, finished_at, synced_at
    ) values (
      target_organization_id, target_runtime_id, target_task_id, current_run_ref,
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
    seen := seen || current_run_ref;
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

  -- The mirror's own check constraint is the allowlist; a kind the upstream
  -- event stream invents beyond it lands as null rather than failing the sync.
  clean_block_kind := case
    when target_block_kind in ('needs_input', 'capability', 'transient', 'dependency')
      then target_block_kind
    else null
  end;

  update public.runtime_agent_tasks
  set consecutive_failures = trailing_failures,
      last_failure_error = case when trailing_failures > 0 then latest_error end,
      block_kind = clean_block_kind,
      block_reason = left(nullif(target_block_reason, ''), 2000)
  where runtime_id = target_runtime_id
    and task_id = target_task_id
    and (consecutive_failures is distinct from trailing_failures
         or last_failure_error is distinct from
            case when trailing_failures > 0 then latest_error end
         or block_kind is distinct from clean_block_kind
         or block_reason is distinct from left(nullif(target_block_reason, ''), 2000));

  return written;
end;
$function$;
