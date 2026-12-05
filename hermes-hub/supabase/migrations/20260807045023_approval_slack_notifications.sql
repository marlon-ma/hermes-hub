-- One-tap Slack approvals, outbound half: the worker DMs a Block Kit card for
-- every pending approval exactly once. Claim semantics (stamp-then-return in
-- one definer call, gated on serving the runtime) make the notification
-- restart-safe and double-post-proof; the worker keeps zero write access to
-- the approvals table itself.

alter table public.approvals add column slack_notified_at timestamptz;
grant select (slack_notified_at) on public.approvals to authenticated;

create index approvals_unnotified_pending_idx
  on public.approvals (runtime_id, created_at)
  where status = 'pending' and slack_notified_at is null and runtime_id is not null;

create or replace function public.claim_approval_notification(
  target_approval_id uuid
)
returns table (
  slack_team_id text,
  slack_user_id text,
  action text,
  payload_summary jsonb,
  expires_at timestamptz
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
  -- returned), the poll must not revisit this approval forever.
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
    approval.expires_at
  from public.platform_identities as identity
  where identity.user_id = approval.user_id
    and identity.organization_id = approval.organization_id
    and identity.provider = 'slack'
  limit 1;
end;
$$;

revoke all on function public.claim_approval_notification(uuid) from public, anon;
grant execute on function public.claim_approval_notification(uuid) to authenticated;
