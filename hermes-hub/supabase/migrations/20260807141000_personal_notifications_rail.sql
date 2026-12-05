-- The unified outbound notification rail (audit features "Proactive DMs" +
-- "Notifications: wire the runtime's outbound rail").
--
-- One outbox (`personal_notifications`) feeds two surfaces from one write:
-- the Hub bell (owner-only SELECT) and proactive Slack DMs (the worker's
-- 15-second delivery loop). Writers are the runtime worker via definer RPC
-- (Kanban block/failure events, routine completions) and server routes via
-- service_role. One rules table (`personal_notification_rules`) governs the
-- Slack leg only — the bell always shows the event; a disabled rule means the
-- DM is recorded as `suppressed`, never that the event vanishes.
--
-- Privacy: notification bodies are titles/slugs the mirror already persists
-- (task titles, routine names, error codes) — never run output or
-- conversation content. Cron run bodies stay on the host per
-- cron_output_collector.py's contract; only "routine X finished" transits.
--
-- Idempotency follows 20260807050000: a UNIQUE dedupe_key, enforced by the
-- database, so a restarted worker or a re-read board cannot double-enqueue,
-- and `on conflict do nothing` makes enqueue safely retryable.

-- ── 1. Rules ────────────────────────────────────────────────────────────────

create table public.personal_notification_rules (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  event_kind text not null check (event_kind in (
    'agent_run_failed', 'agent_run_completed', 'task_blocked_needs_input',
    'approval_pending', 'daily_digest'
  )),
  channel text not null default 'slack' check (channel in ('slack')),
  enabled boolean not null default true,
  quiet_hours_start smallint check (quiet_hours_start is null or quiet_hours_start between 0 and 23),
  quiet_hours_end smallint check (quiet_hours_end is null or quiet_hours_end between 0 and 23),
  timezone text check (timezone is null or (length(timezone) between 1 and 64 and timezone ~ '^[A-Za-z0-9_+/-]+$')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, event_kind)
);

alter table public.personal_notification_rules enable row level security;

-- A missing row means "default": the worker enables task_blocked_needs_input
-- and agent_run_failed and leaves the rest off (opt-in beats noise at pilot
-- scale). Rows only exist once the owner touches a toggle.

create policy "users manage their notification rules select"
on public.personal_notification_rules
for select to authenticated
using (user_id = (select auth.uid()) and (select private.is_org_member(organization_id)));

create policy "users manage their notification rules insert"
on public.personal_notification_rules
for insert to authenticated
with check (user_id = (select auth.uid()) and (select private.is_org_member(organization_id)));

create policy "users manage their notification rules update"
on public.personal_notification_rules
for update to authenticated
using (user_id = (select auth.uid()) and (select private.is_org_member(organization_id)))
with check (user_id = (select auth.uid()) and (select private.is_org_member(organization_id)));

create policy "users manage their notification rules delete"
on public.personal_notification_rules
for delete to authenticated
using (user_id = (select auth.uid()) and (select private.is_org_member(organization_id)));

revoke all on public.personal_notification_rules from public, anon, authenticated;
grant select (
  id, organization_id, user_id, event_kind, channel, enabled,
  quiet_hours_start, quiet_hours_end, timezone, created_at, updated_at
) on public.personal_notification_rules to authenticated;
grant insert (
  organization_id, user_id, event_kind, channel, enabled,
  quiet_hours_start, quiet_hours_end, timezone
) on public.personal_notification_rules to authenticated;
grant update (
  enabled, quiet_hours_start, quiet_hours_end, timezone, updated_at
) on public.personal_notification_rules to authenticated;
grant delete on public.personal_notification_rules to authenticated;
-- Column-level grants are the norm for service_role in this schema (see
-- 20260806172617); grant explicitly rather than assuming table-wide access.
grant select, insert, update, delete on public.personal_notification_rules to service_role;

-- ── 2. Outbox ───────────────────────────────────────────────────────────────

create table public.personal_notifications (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  runtime_id uuid references public.runtime_instances(id) on delete set null,
  event_kind text not null check (event_kind in (
    'agent_run_failed', 'agent_run_completed', 'task_blocked_needs_input',
    'approval_pending', 'daily_digest'
  )),
  title text not null check (length(title) between 1 and 200),
  body text not null default '' check (length(body) <= 4000),
  hub_link text check (hub_link is null or (length(hub_link) <= 600 and hub_link ~ '^(/|https://)')),
  status text not null default 'pending' check (status in ('pending', 'sent', 'suppressed', 'failed')),
  error_code text check (error_code is null or error_code ~ '^[a-z0-9_]{1,80}$'),
  dedupe_key text not null unique check (dedupe_key ~ '^[A-Za-z0-9_.:/-]{8,200}$'),
  claimed_at timestamptz,
  sent_at timestamptz,
  read_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index personal_notifications_owner_idx
  on public.personal_notifications (user_id, created_at desc);
create index personal_notifications_pending_idx
  on public.personal_notifications (status, created_at)
  where status = 'pending';

alter table public.personal_notifications enable row level security;

create policy "users view their notifications"
on public.personal_notifications
for select to authenticated
using (user_id = (select auth.uid()) and (select private.is_org_member(organization_id)));

-- The bell's mark-as-read. The column grant below restricts owners to
-- read_at + updated_at; everything else is worker/service territory.
create policy "users mark their notifications read"
on public.personal_notifications
for update to authenticated
using (user_id = (select auth.uid()) and (select private.is_org_member(organization_id)))
with check (user_id = (select auth.uid()) and (select private.is_org_member(organization_id)));

create policy "workers view served personal notifications"
on public.personal_notifications
for select to authenticated
using (
  exists (
    select 1 from public.runtime_instances as instance
    where instance.user_id = personal_notifications.user_id
      and instance.workspace_mode = 'personal'
      and (select private.runtime_worker_serves_runtime(instance.id))
  )
);

revoke all on public.personal_notifications from public, anon, authenticated;
grant select (
  id, organization_id, user_id, runtime_id, event_kind, title, body, hub_link,
  status, error_code, dedupe_key, sent_at, read_at, created_at, updated_at
) on public.personal_notifications to authenticated;
grant update (read_at, updated_at) on public.personal_notifications to authenticated;
grant select, insert, update on public.personal_notifications to service_role;

-- ── 3. Enqueue (worker writer) ──────────────────────────────────────────────

create or replace function public.enqueue_personal_notification(
  target_runtime_id uuid,
  target_event_kind text,
  target_title text,
  target_body text,
  target_hub_link text,
  target_dedupe_key text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_organization_id uuid;
  target_user_id uuid;
  inserted_id uuid;
begin
  if not (select private.runtime_worker_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This worker does not serve that runtime.';
  end if;
  -- No in-body event_kind allowlist here on purpose: this used to be a third
  -- copy of the vocabulary (alongside the two table CHECKs below), and it
  -- drifted out of sync when 20260807145200 widened those CHECKs to add
  -- 'project_shared' — this DEFINER function kept rejecting it. The INSERT
  -- below enforces personal_notifications_event_kind_check directly, so
  -- there is exactly one place that lists valid kinds. See S3 in the
  -- 20260807 integration review.
  if target_dedupe_key !~ '^[A-Za-z0-9_.:/-]{8,200}$' then
    raise check_violation using message = 'Invalid dedupe key.';
  end if;
  if target_title is null or length(btrim(target_title)) = 0 then
    raise check_violation using message = 'A title is required.';
  end if;

  select instance.organization_id, instance.user_id
    into target_organization_id, target_user_id
  from public.runtime_instances as instance
  where instance.id = target_runtime_id;
  if target_organization_id is null or target_user_id is null then
    raise object_not_in_prerequisite_state using message = 'Unknown runtime or ownerless runtime.';
  end if;

  insert into public.personal_notifications (
    organization_id, user_id, runtime_id, event_kind, title, body, hub_link, dedupe_key
  )
  values (
    target_organization_id, target_user_id, target_runtime_id, target_event_kind,
    left(btrim(target_title), 200), left(coalesce(target_body, ''), 4000),
    case when target_hub_link ~ '^(/|https://)' then left(target_hub_link, 600) end,
    target_dedupe_key
  )
  on conflict (dedupe_key) do nothing
  returning id into inserted_id;

  return inserted_id;
end;
$$;

revoke all on function public.enqueue_personal_notification(uuid, text, text, text, text, text) from public, anon;
grant execute on function public.enqueue_personal_notification(uuid, text, text, text, text, text) to authenticated;

-- ── 4. Claim (worker delivery loop) ─────────────────────────────────────────

-- Returns pending rows for owners this worker serves, joined with the rule
-- row (nullable — the worker applies the documented defaults) and the Slack
-- identity, plus a 24h sent count for the per-user rate cap. `claimed_at`
-- is a 2-minute soft lease, not a state: a worker that dies mid-batch leaves
-- the row pending and a later pass retries it.
create or replace function public.claim_personal_notifications(
  target_limit integer default 20
)
returns table (
  notification_id uuid,
  user_id uuid,
  event_kind text,
  title text,
  body text,
  hub_link text,
  created_at timestamptz,
  rule_enabled boolean,
  quiet_hours_start smallint,
  quiet_hours_end smallint,
  rule_timezone text,
  slack_team_id text,
  slack_user_id text,
  sent_last_day integer
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  if target_limit is null or target_limit < 1 or target_limit > 50 then
    raise check_violation using message = 'Limit must be between 1 and 50.';
  end if;

  return query
  with mine as (
    select n.id
    from public.personal_notifications as n
    where n.status = 'pending'
      and (n.claimed_at is null or n.claimed_at < now() - interval '2 minutes')
      and exists (
        select 1 from public.runtime_instances as instance
        where instance.user_id = n.user_id
          and instance.workspace_mode = 'personal'
          and (select private.runtime_worker_serves_runtime(instance.id))
      )
    order by n.created_at
    limit target_limit
    for update skip locked
  ), claimed as (
    update public.personal_notifications as n
    set claimed_at = now(), updated_at = now()
    from mine
    where n.id = mine.id
    returning n.id, n.user_id, n.event_kind, n.title, n.body, n.hub_link, n.created_at
  )
  select
    claimed.id,
    claimed.user_id,
    claimed.event_kind,
    claimed.title,
    claimed.body,
    claimed.hub_link,
    claimed.created_at,
    rule.enabled,
    rule.quiet_hours_start,
    rule.quiet_hours_end,
    rule.timezone,
    identity.provider_tenant_id,
    identity.provider_user_id,
    (
      select count(*)::integer from public.personal_notifications as sent
      where sent.user_id = claimed.user_id
        and sent.status = 'sent'
        and sent.sent_at > now() - interval '24 hours'
    )
  from claimed
  left join public.personal_notification_rules as rule
    on rule.user_id = claimed.user_id and rule.event_kind = claimed.event_kind
  left join public.platform_identities as identity
    on identity.user_id = claimed.user_id and identity.provider = 'slack_personal';
end;
$$;

revoke all on function public.claim_personal_notifications(integer) from public, anon;
grant execute on function public.claim_personal_notifications(integer) to authenticated;

-- ── 5. Finish ───────────────────────────────────────────────────────────────

create or replace function public.finish_personal_notification(
  target_notification_id uuid,
  target_status text,
  target_error_code text default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  owner_user_id uuid;
  current_status text;
begin
  if target_status not in ('sent', 'suppressed', 'failed') then
    raise check_violation using message = 'Invalid notification outcome.';
  end if;
  if target_error_code is not null and target_error_code !~ '^[a-z0-9_]{1,80}$' then
    raise check_violation using message = 'Invalid error code.';
  end if;

  select notification.user_id, notification.status
    into owner_user_id, current_status
  from public.personal_notifications as notification
  where notification.id = target_notification_id
  for update;

  if owner_user_id is null then
    raise object_not_in_prerequisite_state using message = 'Unknown notification.';
  end if;
  if not exists (
    select 1 from public.runtime_instances as instance
    where instance.user_id = owner_user_id
      and instance.workspace_mode = 'personal'
      and (select private.runtime_worker_serves_runtime(instance.id))
  ) then
    raise insufficient_privilege using message = 'This worker does not serve that owner.';
  end if;
  if current_status <> 'pending' then
    raise object_not_in_prerequisite_state using message = 'Notification is not pending.';
  end if;

  update public.personal_notifications
  set status = target_status,
      error_code = target_error_code,
      sent_at = case when target_status = 'sent' then now() end,
      updated_at = now()
  where id = target_notification_id;
end;
$$;

revoke all on function public.finish_personal_notification(uuid, text, text) from public, anon;
grant execute on function public.finish_personal_notification(uuid, text, text) to authenticated;
