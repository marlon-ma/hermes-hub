-- S5 (20260807 integration review): approval_pending has copy + a working
-- checkbox on the notification settings card, but ApprovalSync._notify
-- (hermes_runtime_worker.py) DMs a one-tap approval card unconditionally —
-- the toggle was inert in the OFF direction. Fix it at the source: the
-- claim RPC itself now looks up personal_notification_rules for
-- (user_id, event_kind='approval_pending', channel='slack') and reports
-- whether the DM leg is enabled. Default is ON (no rule row = today's
-- behavior, matching every other kind's "opt-in beats noise" default table
-- in DEFAULT_ENABLED_KINDS EXCEPT this one, which was never opt-in because
-- it had no toggle to opt out of before now).
--
-- The claimed row is still returned (and slack_notified_at is still
-- stamped exactly once, same as before) even when the rule is OFF, so the
-- worker can log an honest "rule_disabled" outcome instead of the
-- misleading "no_slack_identity" it would otherwise print — the approval
-- itself is untouched either way; only the proactive DM is gated. The Hub
-- approvals card remains the unconditional surface, same as an owner with
-- no linked Slack identity.
--
-- CREATE OR REPLACE FUNCTION cannot change a function's return type, so the
-- prior two-generation definition (20260807045023, patched by 20260807045256
-- for the slack_personal provider fix) must be dropped first.
drop function if exists public.claim_approval_notification(uuid);

create function public.claim_approval_notification(
  target_approval_id uuid
)
returns table (
  slack_team_id text,
  slack_user_id text,
  action text,
  payload_summary jsonb,
  expires_at timestamptz,
  notify_enabled boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  approval record;
begin
  select a.id, a.organization_id, a.user_id, a.runtime_id, a.status,
         a.expires_at, a.slack_notified_at, a.action, a.payload_summary
  into approval
  from public.approvals as a
  where a.id = target_approval_id;
  if approval is null or approval.runtime_id is null then
    return;
  end if;
  if not (select private.runtime_worker_serves_runtime(approval.runtime_id)) then
    raise insufficient_privilege using message = 'This worker does not serve that runtime.';
  end if;
  if approval.status <> 'pending'
     or approval.expires_at <= now()
     or approval.slack_notified_at is not null then
    return;
  end if;

  -- Stamp first: even when the owner has no linked Slack identity (zero rows
  -- returned) or has the rule off, the poll must not revisit this approval.
  update public.approvals
  set slack_notified_at = now()
  where id = approval.id and slack_notified_at is null;
  if not found then
    return;
  end if;

  return query
  select
    identity.provider_tenant_id,
    identity.provider_user_id,
    approval.action,
    approval.payload_summary,
    approval.expires_at,
    coalesce(rule.enabled, true) as notify_enabled
  from public.platform_identities as identity
  left join public.personal_notification_rules as rule
    on rule.user_id = approval.user_id
   and rule.event_kind = 'approval_pending'
   and rule.channel = 'slack'
  where identity.user_id = approval.user_id
    and identity.organization_id = approval.organization_id
    and identity.provider = 'slack_personal'
  limit 1;
end;
$$;

revoke all on function public.claim_approval_notification(uuid) from public, anon;
grant execute on function public.claim_approval_notification(uuid) to authenticated;
