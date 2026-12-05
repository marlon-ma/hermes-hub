-- Saad-as-CEO dispatch, leg 3: close the loop from a finished Kanban card back
-- to the Slack thread that asked for it.
--
-- The provenance chain is pure data, no prompt discipline involved:
-- `kanban_create` stamps the originating api_server session id on the card
-- (hermes-agent `tools/kanban_tools.py:_handle_create`), and Slack-originated
-- turns run under the stable `slack_personal_<hash>` session id that
-- `enqueue_personal_slack_event` derived (20260806181545). So
-- card.session_id → runtime_jobs.session_id → personal_slack_deliveries gives
-- the exact DM thread to answer into.
--
-- Design borrowed deliberately from paperclip (paperclipai/paperclip):
--   * at-most-one notification per (task, kind) is a UNIQUE constraint, not a
--     check-then-insert in the worker — retries and worker restarts cannot
--     double-post;
--   * a candidate that cannot be routed is recorded as `skipped` with a
--     machine-readable reason instead of being dropped, so "why didn't Slack
--     get a reply?" is one query.
--
-- Result privacy: the card's result body is NOT stored here. The worker holds
-- the full board JSON in memory for the seconds between reading it and calling
-- chat.postMessage; the mirror keeps stripping personal results
-- (20260806210500) and this table only records routing + outcome.

-- ── 1. Card provenance in the mirror ────────────────────────────────────────

alter table public.runtime_agent_tasks
  add column session_id text
  check (session_id is null or session_id ~ '^[A-Za-z0-9_.:-]{1,128}$');

grant select (session_id) on public.runtime_agent_tasks to authenticated;

-- Same signature as 20260806210500 — an old worker that does not send
-- `session_id` keeps working, the column just stays null for its rows.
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
  target_workspace_mode text;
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

  select instance.organization_id, instance.workspace_mode
    into target_organization_id, target_workspace_mode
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
      -- The personal-result privacy guard (20260806210500) moves into the
      -- definer so it cannot be forgotten by a caller: personal boards never
      -- persist result bodies here, whatever the worker sends.
      case
        when target_workspace_mode = 'personal' then null
        else nullif(entry->>'result', '')
      end                                                          as result,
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

-- ── 2. The notification ledger ──────────────────────────────────────────────

create table public.personal_task_notifications (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  user_id uuid references auth.users(id) on delete cascade,
  task_id text not null check (length(task_id) between 1 and 128),
  -- `done`/`blocked` fire when the card reaches that status; `stalled` is the
  -- one-shot liveness nudge for a card that has sat in `running` too long.
  kind text not null check (kind in ('done', 'blocked', 'stalled')),
  session_id text not null check (session_id ~ '^[A-Za-z0-9_.:-]{1,128}$'),
  slack_team_id text check (slack_team_id is null or slack_team_id ~ '^[A-Z0-9]{2,32}$'),
  slack_channel_id text check (slack_channel_id is null or slack_channel_id ~ '^D[A-Z0-9]{1,31}$'),
  slack_thread_ts text check (slack_thread_ts is null or slack_thread_ts ~ '^[0-9]{1,20}\.[0-9]{1,20}$'),
  status text not null default 'claimed' check (status in ('claimed', 'sent', 'failed', 'skipped')),
  skip_reason text check (skip_reason is null or skip_reason ~ '^[a-z0-9_]{1,80}$'),
  error_code text check (error_code is null or error_code ~ '^[a-z0-9_]{1,80}$'),
  delivered_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- The idempotency core: a retried claim, a restarted worker, or a re-synced
  -- board cannot mint a second notification for the same card transition.
  unique (runtime_id, task_id, kind)
);

create index personal_task_notifications_owner_idx
  on public.personal_task_notifications (user_id, created_at desc);

alter table public.personal_task_notifications enable row level security;

create policy "users view their task notifications"
on public.personal_task_notifications
for select to authenticated
using (
  user_id = (select auth.uid())
  and (select private.is_org_member(organization_id))
);

create policy "workers view assigned task notifications"
on public.personal_task_notifications
for select to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)));

-- No direct INSERT/UPDATE for anyone: all writes go through the definer RPCs
-- below, mirroring sync_runtime_agent_tasks.
revoke all on public.personal_task_notifications from public, anon, authenticated;
grant select (
  id, organization_id, runtime_id, user_id, task_id, kind, session_id,
  slack_team_id, slack_channel_id, slack_thread_ts,
  status, skip_reason, error_code, delivered_at, created_at, updated_at
) on public.personal_task_notifications to authenticated;

-- ── 3. Claim: candidates in, newly-claimed Slack routes out ────────────────

create or replace function public.claim_personal_task_notifications(
  target_runtime_id uuid,
  target_candidates jsonb
)
returns table (
  notification_id uuid,
  task_id text,
  kind text,
  slack_team_id text,
  slack_channel_id text,
  slack_thread_ts text,
  user_id uuid
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  target_organization_id uuid;
begin
  if not (select private.runtime_worker_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This worker does not serve that runtime.';
  end if;
  if jsonb_typeof(target_candidates) <> 'array' then
    raise check_violation using message = 'Candidates must be a JSON array.';
  end if;
  if jsonb_array_length(target_candidates) > 200 then
    raise check_violation using message = 'Too many candidates in one claim.';
  end if;

  select instance.organization_id into target_organization_id
  from public.runtime_instances as instance
  where instance.id = target_runtime_id;
  if target_organization_id is null then
    raise object_not_in_prerequisite_state using message = 'Unknown runtime.';
  end if;

  return query
  with candidate as (
    select
      entry->>'task_id'    as task_id,
      entry->>'kind'       as kind,
      entry->>'session_id' as session_id
    from jsonb_array_elements(target_candidates) as entry
    where (entry->>'task_id') ~ '^[A-Za-z0-9_.:-]{1,128}$'
      and (entry->>'kind') in ('done', 'blocked', 'stalled')
      and (entry->>'session_id') ~ '^slack_personal_[A-Za-z0-9_.:-]{1,110}$'
  ), routed as (
    -- The youngest job for the card's session names the DM thread. The thread
    -- root (`coalesce(thread_ts, message_ts)`) is stable for every message of
    -- the conversation, so replies land in the thread the request came from.
    select distinct on (candidate.task_id, candidate.kind)
      candidate.task_id,
      candidate.kind,
      candidate.session_id,
      delivery.slack_team_id,
      delivery.slack_channel_id,
      coalesce(delivery.slack_thread_ts, delivery.slack_message_ts) as slack_thread_ts,
      delivery.user_id
    from candidate
    left join public.runtime_jobs as job
      on job.runtime_id = target_runtime_id
     and job.session_id = candidate.session_id
    left join public.personal_slack_deliveries as delivery
      on delivery.runtime_job_id = job.id
    order by candidate.task_id, candidate.kind, job.created_at desc nulls last
  ), inserted as (
    insert into public.personal_task_notifications (
      organization_id, runtime_id, user_id, task_id, kind, session_id,
      slack_team_id, slack_channel_id, slack_thread_ts, status, skip_reason
    )
    select
      target_organization_id, target_runtime_id, routed.user_id,
      routed.task_id, routed.kind, routed.session_id,
      routed.slack_team_id, routed.slack_channel_id, routed.slack_thread_ts,
      case when routed.slack_channel_id is null then 'skipped' else 'claimed' end,
      case when routed.slack_channel_id is null then 'no_slack_route' end
    from routed
    on conflict (runtime_id, task_id, kind) do nothing
    returning
      personal_task_notifications.id,
      personal_task_notifications.task_id,
      personal_task_notifications.kind,
      personal_task_notifications.slack_team_id,
      personal_task_notifications.slack_channel_id,
      personal_task_notifications.slack_thread_ts,
      personal_task_notifications.user_id,
      personal_task_notifications.status
  )
  select
    inserted.id, inserted.task_id, inserted.kind,
    inserted.slack_team_id, inserted.slack_channel_id, inserted.slack_thread_ts,
    inserted.user_id
  from inserted
  where inserted.status = 'claimed';
end;
$$;

revoke all on function public.claim_personal_task_notifications(uuid, jsonb) from public, anon;
grant execute on function public.claim_personal_task_notifications(uuid, jsonb) to authenticated;

-- ── 4. Finish: record the Slack outcome ────────────────────────────────────

create or replace function public.finish_personal_task_notification(
  target_notification_id uuid,
  target_error_code text default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  owning_runtime_id uuid;
  current_status text;
begin
  if target_error_code is not null and target_error_code !~ '^[a-z0-9_]{1,80}$' then
    raise check_violation using message = 'Invalid error code.';
  end if;

  select notification.runtime_id, notification.status
    into owning_runtime_id, current_status
  from public.personal_task_notifications as notification
  where notification.id = target_notification_id
  for update;

  if owning_runtime_id is null then
    raise object_not_in_prerequisite_state using message = 'Unknown notification.';
  end if;
  if not (select private.runtime_worker_serves_runtime(owning_runtime_id)) then
    raise insufficient_privilege using message = 'This worker does not serve that runtime.';
  end if;
  if current_status <> 'claimed' then
    raise object_not_in_prerequisite_state using message = 'Notification is not claimed.';
  end if;

  update public.personal_task_notifications
  set status = case when target_error_code is null then 'sent' else 'failed' end,
      error_code = target_error_code,
      delivered_at = now(),
      updated_at = now()
  where id = target_notification_id;
end;
$$;

revoke all on function public.finish_personal_task_notification(uuid, text) from public, anon;
grant execute on function public.finish_personal_task_notification(uuid, text) to authenticated;
