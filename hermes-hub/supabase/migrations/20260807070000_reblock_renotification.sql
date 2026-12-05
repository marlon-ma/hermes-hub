-- A card that blocks again after being unblocked should notify again.
--
-- The UNIQUE (runtime, task, kind) idempotency in 20260807050000 deliberately
-- makes each notification once-ever — right for `done` and the `stalled`
-- nudge, wrong for `blocked`: unblock → fails again → silence. The fix keeps
-- the constraint (concurrent claims still cannot double-post) and adds a reset
-- lane: the worker reports which Slack-originated cards are currently back in
-- an active state, and their `blocked` rows are deleted so the next block can
-- claim fresh. `done` and `stalled` rows are never reset.
--
-- The signature gains `target_resets` with a default. The old two-argument
-- function is dropped first — leaving it would create an overload ambiguity
-- for PostgREST calls that omit the new argument.

drop function if exists public.claim_personal_task_notifications(uuid, jsonb);

create or replace function public.claim_personal_task_notifications(
  target_runtime_id uuid,
  target_candidates jsonb,
  target_resets jsonb default '[]'::jsonb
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
  if jsonb_typeof(target_resets) <> 'array' then
    raise check_violation using message = 'Resets must be a JSON array.';
  end if;
  if jsonb_array_length(target_resets) > 500 then
    raise check_violation using message = 'Too many resets in one claim.';
  end if;

  select instance.organization_id into target_organization_id
  from public.runtime_instances as instance
  where instance.id = target_runtime_id;
  if target_organization_id is null then
    raise object_not_in_prerequisite_state using message = 'Unknown runtime.';
  end if;

  -- Cards back in an active state release their `blocked` notification slot.
  delete from public.personal_task_notifications as notification
  where notification.runtime_id = target_runtime_id
    and notification.kind = 'blocked'
    and notification.task_id in (
      select entry->>'task_id'
      from jsonb_array_elements(target_resets) as entry
      where (entry->>'task_id') ~ '^[A-Za-z0-9_.:-]{1,128}$'
    );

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

revoke all on function public.claim_personal_task_notifications(uuid, jsonb, jsonb) from public, anon;
grant execute on function public.claim_personal_task_notifications(uuid, jsonb, jsonb) to authenticated;
