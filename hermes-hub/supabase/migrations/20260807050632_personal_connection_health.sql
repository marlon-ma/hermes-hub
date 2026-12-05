-- Connection health monitor: the worker probes each personal runtime's Google
-- connection every 6 hours (the probe itself refreshes near-expiry tokens, so
-- it doubles as keep-alive) and persists health states — never token material.
-- Owners read their own rows; all writes go through definer RPCs gated on
-- serving the runtime, so the worker holds no direct grants on the table.

create table public.personal_connection_health (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  provider text not null check (provider = 'google'),
  account_id text not null check (length(account_id) between 1 and 64),
  health text not null check (
    health in ('healthy', 'reauthorize_required', 'disconnected', 'unreachable')
  ),
  expires_at timestamptz,
  checked_at timestamptz not null default now(),
  -- A single failed probe must never flip a healthy account; 'unreachable'
  -- shows only after two consecutive misses.
  consecutive_failures integer not null default 0 check (consecutive_failures between 0 and 100),
  last_nudged_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (runtime_id, provider, account_id)
);

create index personal_connection_health_owner_idx
  on public.personal_connection_health (user_id, checked_at desc);

alter table public.personal_connection_health enable row level security;

create policy "owners view their connection health"
on public.personal_connection_health
for select to authenticated
using (user_id = (select auth.uid()));

revoke all on public.personal_connection_health from public, anon, authenticated;
grant select on public.personal_connection_health to authenticated;

-- Probe result for one account. Returns (id, health) so the worker can decide
-- whether a reauthorization nudge is due without a second read.
create or replace function public.record_personal_connection_health(
  target_runtime_id uuid,
  target_provider text,
  target_account_id text,
  target_health text,
  target_expires_at timestamptz
)
returns table (health_id uuid, recorded_health text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  owner record;
begin
  if not (select private.runtime_worker_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This worker does not serve that runtime.';
  end if;
  if target_provider <> 'google'
     or target_health not in ('healthy', 'reauthorize_required', 'disconnected')
     or target_account_id !~ '^[a-z0-9][a-z0-9_-]{0,63}$' then
    raise check_violation using message = 'Invalid connection health report.';
  end if;

  select organization_id, user_id into owner
  from public.runtime_instances where id = target_runtime_id;
  if owner.user_id is null then
    raise object_not_in_prerequisite_state using message = 'Runtime has no owner.';
  end if;

  return query
  insert into public.personal_connection_health as row (
    organization_id, user_id, runtime_id, provider, account_id,
    health, expires_at, checked_at, consecutive_failures, updated_at
  ) values (
    owner.organization_id, owner.user_id, target_runtime_id, target_provider,
    target_account_id, target_health, target_expires_at, now(), 0, now()
  )
  on conflict (runtime_id, provider, account_id) do update set
    health = excluded.health,
    expires_at = excluded.expires_at,
    checked_at = now(),
    consecutive_failures = 0,
    updated_at = now()
  returning row.id, row.health;
end;
$$;

revoke all on function public.record_personal_connection_health(uuid, text, text, text, timestamptz) from public, anon;
grant execute on function public.record_personal_connection_health(uuid, text, text, text, timestamptz) to authenticated;

-- A probe that could not reach the container at all: bump failures on every
-- existing row for the runtime; the stored health only flips to 'unreachable'
-- on the second consecutive miss.
create or replace function public.mark_personal_connections_unreachable(
  target_runtime_id uuid
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not (select private.runtime_worker_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This worker does not serve that runtime.';
  end if;
  update public.personal_connection_health
  set consecutive_failures = least(consecutive_failures + 1, 100),
      health = case when consecutive_failures + 1 >= 2 then 'unreachable' else health end,
      updated_at = now()
  where runtime_id = target_runtime_id;
end;
$$;

revoke all on function public.mark_personal_connections_unreachable(uuid) from public, anon;
grant execute on function public.mark_personal_connections_unreachable(uuid) to authenticated;

-- Slack nudge throttle: claim at most one nudge per account per 24h, only
-- while reauthorization is actually required. Same stamp-then-return shape as
-- the approval notifier, so a crash never double-pings.
create or replace function public.claim_connection_health_nudge(
  target_health_id uuid
)
returns table (slack_team_id text, slack_user_id text, account_id text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  row_record record;
begin
  select h.id, h.organization_id, h.user_id, h.runtime_id, h.health,
         h.account_id, h.last_nudged_at
  into row_record
  from public.personal_connection_health as h
  where h.id = target_health_id;
  if row_record is null then
    return;
  end if;
  if not (select private.runtime_worker_serves_runtime(row_record.runtime_id)) then
    raise insufficient_privilege using message = 'This worker does not serve that runtime.';
  end if;
  if row_record.health <> 'reauthorize_required'
     or (row_record.last_nudged_at is not null and row_record.last_nudged_at > now() - interval '24 hours') then
    return;
  end if;

  update public.personal_connection_health
  set last_nudged_at = now(), updated_at = now()
  where id = row_record.id
    and (last_nudged_at is null or last_nudged_at <= now() - interval '24 hours');
  if not found then
    return;
  end if;

  return query
  select identity.provider_tenant_id, identity.provider_user_id, row_record.account_id
  from public.platform_identities as identity
  where identity.user_id = row_record.user_id
    and identity.organization_id = row_record.organization_id
    and identity.provider = 'slack_personal'
  limit 1;
end;
$$;

revoke all on function public.claim_connection_health_nudge(uuid) from public, anon;
grant execute on function public.claim_connection_health_nudge(uuid) to authenticated;
