-- Mirror personal task results into the Hub, by owner decision (2026-08-07).
--
-- 20260806210500 deliberately kept personal card results inside the container.
-- That left non-Slack-originated work (Hub-dispatched cards, scheduled runs)
-- with no place to read the outcome: the Slack rail only serves
-- slack_personal_* cards, so a done card on /tasks showed status but no result.
-- The owner chose visibility: mirror the bounded result (8000 chars, same as
-- company cards) for personal runtimes too.
--
-- Privacy boundary that remains: RLS on runtime_agent_tasks scopes reads to
-- callers who can see the runtime_instances row — for a personal runtime that
-- is its owner. Chat bodies still never touch this database; this mirrors only
-- what the agent chose to write into a card's result field.
--
-- Same signature again; both deploy orders are safe (an old worker strips
-- client-side and simply sends no result; an old function strips server-side).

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
      nullif(left(entry->>'session_id', 128), '')                  as session_id,
      (entry->>'task_created_at')::timestamptz                     as task_created_at,
      (entry->>'started_at')::timestamptz                          as started_at,
      (entry->>'completed_at')::timestamptz                        as completed_at,
      (entry->>'last_heartbeat_at')::timestamptz                   as last_heartbeat_at
    from jsonb_array_elements(target_tasks) as entry
  ), written_rows as (
    insert into public.runtime_agent_tasks (
      organization_id, runtime_id, task_id, assignee, title, status, block_kind,
      priority, consecutive_failures, last_failure_error, result, session_id,
      task_created_at, started_at, completed_at, last_heartbeat_at, synced_at
    )
    select
      target_organization_id, target_runtime_id, incoming.task_id, incoming.assignee,
      left(incoming.title, 500), incoming.status, incoming.block_kind,
      incoming.priority, incoming.consecutive_failures,
      left(incoming.last_failure_error, 2000), left(incoming.result, 8000),
      case when incoming.session_id ~ '^[A-Za-z0-9_.:-]{1,128}$' then incoming.session_id end,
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
      session_id = excluded.session_id,
      task_created_at = excluded.task_created_at,
      started_at = excluded.started_at,
      completed_at = excluded.completed_at,
      last_heartbeat_at = excluded.last_heartbeat_at,
      synced_at = now()
    returning task_id
  )
  select array_agg(task_id), count(*)::integer into seen_ids, written from written_rows;

  delete from public.runtime_agent_tasks
  where runtime_id = target_runtime_id
    and task_id <> all(coalesce(seen_ids, array[]::text[]));

  return coalesce(written, 0);
end;
$$;

revoke all on function public.sync_runtime_agent_tasks(uuid, jsonb) from public, anon;
grant execute on function public.sync_runtime_agent_tasks(uuid, jsonb) to authenticated;
