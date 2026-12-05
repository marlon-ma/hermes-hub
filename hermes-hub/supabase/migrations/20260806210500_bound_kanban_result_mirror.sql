-- Keep the Kanban mirror a status line, not a transcript.
--
-- runtime_agent_tasks mirrors each runtime's Kanban board into the Hub so the
-- dashboard can query Postgres instead of reaching a headless container. But a
-- task's `result` is whatever the agent wrote when it finished — on a personal
-- runtime that is the employee's own working output, which must stay inside the
-- container. 20260806191006 truncated it to 8000 characters, wide enough to
-- carry a real transcript into Supabase.
--
-- Draw the same boundary 20260806170217 draws for job plaintext: a personal
-- runtime mirrors only a short status line (280 chars), and its failure text is
-- bounded to 500. A company runtime — a shared board the organization already
-- sees — keeps the fuller 2000-character status. The cap is applied inside the
-- definer, where the runtime's workspace_mode is known, so no caller can widen
-- it, and the column CHECK is lowered to 2000 as a backstop.

-- Lower the ceiling. Backfill first so the tighter constraint can be added:
-- there are 0 rows today, but a replay against a populated database must not
-- fail on a pre-existing long result.
alter table public.runtime_agent_tasks drop constraint if exists runtime_agent_tasks_result_check;
update public.runtime_agent_tasks
   set result = left(result, 2000)
 where result is not null and length(result) > 2000;
alter table public.runtime_agent_tasks add constraint runtime_agent_tasks_result_check
  check (result is null or length(result) <= 2000);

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
  runtime_workspace_mode text;
  result_limit integer;
  failure_limit integer;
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

  select instance.organization_id, instance.workspace_mode
    into target_organization_id, runtime_workspace_mode
  from public.runtime_instances as instance
  where instance.id = target_runtime_id;
  if target_organization_id is null then
    raise object_not_in_prerequisite_state using message = 'Unknown runtime.';
  end if;

  -- A personal runtime's board is the employee's own workspace: mirror a status
  -- line, never the working transcript. A company runtime is a shared board the
  -- organization already sees, so it keeps the fuller status.
  if runtime_workspace_mode = 'personal' then
    result_limit := 280;
    failure_limit := 500;
  else
    result_limit := 2000;
    failure_limit := 2000;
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
      left(incoming.last_failure_error, failure_limit), left(incoming.result, result_limit),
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

comment on column public.runtime_agent_tasks.result is
  'A status line, not a transcript. sync_runtime_agent_tasks truncates it to 280 '
  'characters on a personal runtime so an agent''s working output stays inside '
  'the container — the same boundary 20260806170217 draws for job plaintext. A '
  'company runtime keeps up to 2000.';

comment on function public.sync_runtime_agent_tasks(uuid, jsonb) is
  'Mirrors the Kanban board into the Hub. On a personal runtime it bounds result '
  'to 280 and last_failure_error to 500 characters so the transcript never '
  'leaves the container; a company runtime keeps 2000.';
