-- Kanban notifications for channel-thread cards. personal_slack_deliveries was
-- widened to ^[CDG] on 2026-08-07 (channel mentions), but the notification
-- ledger kept the DM-only ^D shape. A card created in a private/public channel
-- thread therefore hit a CHECK violation inside claim_personal_task_notifications
-- — the whole claim 400'd, kanban_notify_claim_failed logged every pass, and
-- the card never notified (2026-08-08: t_3d50bfda blocked with zero ledger
-- rows, misdiagnosed as a "ghost runtime").

alter table public.personal_task_notifications
  drop constraint personal_task_notifications_slack_channel_id_check;

alter table public.personal_task_notifications
  add constraint personal_task_notifications_slack_channel_id_check
  check (slack_channel_id is null or slack_channel_id ~ '^[CDG][A-Z0-9]{1,31}$');
