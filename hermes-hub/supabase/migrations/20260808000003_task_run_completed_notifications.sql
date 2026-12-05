-- Allow task_run_completed in the notification rail (both the pending rows
-- and the per-user rules), so kanban task completions can notify by default.

alter table public.personal_notifications
  drop constraint personal_notifications_event_kind_check;
alter table public.personal_notifications
  add constraint personal_notifications_event_kind_check check (
    event_kind in (
      'agent_run_failed', 'agent_run_completed', 'task_blocked_needs_input',
      'task_run_completed', 'approval_pending', 'daily_digest', 'project_shared'
    )
  );

alter table public.personal_notification_rules
  drop constraint personal_notification_rules_event_kind_check;
alter table public.personal_notification_rules
  add constraint personal_notification_rules_event_kind_check check (
    event_kind in (
      'agent_run_failed', 'agent_run_completed', 'task_blocked_needs_input',
      'task_run_completed', 'approval_pending', 'daily_digest', 'project_shared'
    )
  );
