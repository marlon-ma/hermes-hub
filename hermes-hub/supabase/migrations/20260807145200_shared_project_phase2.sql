-- Shared projects phase 2: arrival, receipts, revoke tombstone (audit item
-- "Shared projects phase 2: arrival, receipts, revoke — then reply").
--
--  * viewed_at on grants: set on the recipient's first open (definer RPC),
--    shown to the sharer as a read receipt and available to the chat rail as
--    the unread-dot signal for delivered projects.
--  * Tombstone: a recipient whose access was revoked can learn *that* it was
--    revoked and by whom — never the content again. Without this, a revoked
--    share is indistinguishable from a deleted one (a silent 404), which is
--    exactly the trust injury the audit flagged.
--  * Arrival: named shares enqueue a 'project_shared' row on the notify
--    cluster's personal_notifications rail (20260807141000). The Hub writes it
--    via service_role (a documented writer path for that table); the worker's
--    existing delivery loop carries it to Slack.

alter table public.shared_project_grants
  add column viewed_at timestamptz;

grant select (viewed_at) on public.shared_project_grants to authenticated;

-- First-open receipt. Only the recipient's own named grant; org-wide grants
-- carry no per-person receipt (fifty implicit "seen"s would be noise, not
-- signal). Idempotent: only the first open writes.
create or replace function public.mark_shared_project_viewed(
  target_project_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  affected integer;
begin
  if (select auth.uid()) is null then
    raise insufficient_privilege using message = 'Authentication is required.';
  end if;
  update public.shared_project_grants
  set viewed_at = now()
  where shared_project_id = target_project_id
    and grantee_type = 'user'
    and grantee_user_id = (select auth.uid())
    and revoked_at is null
    and viewed_at is null;
  get diagnostics affected = row_count;
  return affected > 0;
end;
$$;

revoke all on function public.mark_shared_project_viewed(uuid) from public, anon;
grant execute on function public.mark_shared_project_viewed(uuid) to authenticated;

-- Tombstone lookup. Definer because can_view_shared_project (rightly) hides
-- the project row once the grant is revoked — this returns only the epitaph:
-- title, who shared it, when access ended. Restricted to the caller's own
-- revoked named grant.
create or replace function public.get_revoked_delivery(
  target_project_id uuid
)
returns table (
  title text,
  owner_label text,
  revoked_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    project.title,
    project.owner_label,
    grant_row.revoked_at
  from public.shared_project_grants as grant_row
  join public.shared_projects as project
    on project.id = grant_row.shared_project_id
  where grant_row.shared_project_id = target_project_id
    and grant_row.grantee_type = 'user'
    and grant_row.grantee_user_id = (select auth.uid())
    and grant_row.revoked_at is not null
  order by grant_row.revoked_at desc
  limit 1;
$$;

revoke all on function public.get_revoked_delivery(uuid) from public, anon;
grant execute on function public.get_revoked_delivery(uuid) to authenticated;

-- Widen the notification rail's event vocabulary for arrivals. The default
-- check-constraint names come from the column definitions in 20260807141000.
alter table public.personal_notifications
  drop constraint personal_notifications_event_kind_check;
alter table public.personal_notifications
  add constraint personal_notifications_event_kind_check check (event_kind in (
    'agent_run_failed', 'agent_run_completed', 'task_blocked_needs_input',
    'approval_pending', 'daily_digest', 'project_shared'
  ));

alter table public.personal_notification_rules
  drop constraint personal_notification_rules_event_kind_check;
alter table public.personal_notification_rules
  add constraint personal_notification_rules_event_kind_check check (event_kind in (
    'agent_run_failed', 'agent_run_completed', 'task_blocked_needs_input',
    'approval_pending', 'daily_digest', 'project_shared'
  ));
