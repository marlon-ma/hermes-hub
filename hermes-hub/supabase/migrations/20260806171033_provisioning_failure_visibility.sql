-- Make a failed personal runtime diagnosable and recoverable.
--
-- Two problems this fixes:
--
-- 1. Every provisioning failure — port pool exhaustion, a missing image tag, a
--    120s health-check timeout, a missing company-base snapshot, OOM — was
--    recorded as the single string `provisioning_failed`. The real cause was
--    printed to journald and nowhere else, so the only person who could tell
--    two failures apart was someone already SSH'd into the droplet.
--    `finish_provisioning` has always validated and stored a specific code; the
--    caller just never supplied one. `failure_detail` now carries the sanitized
--    exception text alongside it.
--
-- 2. Reaching attempt 10 was terminal and unrecoverable through the product.
--    The transition trigger permits `failed -> claimed` only while
--    `attempt_count < 10`, and no transition at all could lower the counter, so
--    recovery meant service-role SQL. This adds one more legal transition —
--    `failed -> pending` with the counter reset to 0 — reachable only through
--    `public.retry_personal_provisioning`. `attempt_count` is not in the
--    `authenticated` update grant, so no client can drive that branch directly.

alter table public.runtime_provisioning_requests
  add column if not exists failure_detail text
  constraint runtime_provisioning_failure_detail_len
    check (failure_detail is null or length(failure_detail) <= 320);

comment on column public.runtime_provisioning_requests.failure_detail is
  'Sanitized, ASCII-only exception text for the most recent failure. Cleared on every re-claim and on retry.';

create or replace function private.enforce_runtime_provisioning_transition()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.organization_id <> new.organization_id
    or old.user_id <> new.user_id
    or old.runtime_id <> new.runtime_id
    or old.workspace_mode <> new.workspace_mode
    or old.assigned_worker_user_id is distinct from new.assigned_worker_user_id
    or old.created_at <> new.created_at then
    raise insufficient_privilege using message = 'Runtime provisioning identity is immutable.';
  end if;

  if old.status = 'pending' and new.status = 'claimed' then
    new.attempt_count := old.attempt_count + 1;
    new.claimed_at := now();
    new.completed_at := null;
    new.error_code := null;
    new.failure_detail := null;
  elsif old.status = 'claimed' and new.status in ('ready', 'failed') then
    new.completed_at := now();
  elsif old.status = 'failed' and new.status = 'claimed' and old.attempt_count < 10 then
    new.attempt_count := old.attempt_count + 1;
    new.claimed_at := now();
    new.completed_at := null;
    new.error_code := null;
    new.failure_detail := null;
  elsif old.status = 'failed' and new.status = 'pending' and new.attempt_count = 0 then
    -- Operator/self retry. Only reachable from a security definer function:
    -- `authenticated` holds no update grant on attempt_count.
    new.claimed_at := null;
    new.completed_at := null;
    new.error_code := null;
    new.failure_detail := null;
  else
    raise insufficient_privilege using message = 'Invalid runtime provisioning transition.';
  end if;
  new.updated_at := now();
  return new;
end;
$$;

revoke all on function private.enforce_runtime_provisioning_transition()
  from public, anon, authenticated;

grant select (failure_detail) on public.runtime_provisioning_requests to authenticated;
grant update (failure_detail) on public.runtime_provisioning_requests to authenticated;

-- Argument-less on purpose: the caller's own row is the only one it can ever
-- mean, so there is no id for a client to get wrong or to probe with.
create or replace function public.retry_personal_provisioning()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  request_id uuid;
  target_runtime_id uuid;
  request_status text;
begin
  if (select auth.uid()) is null then
    raise insufficient_privilege using message = 'Sign in to retry your personal runtime.';
  end if;

  select id, runtime_id, status
    into request_id, target_runtime_id, request_status
  from public.runtime_provisioning_requests
  where user_id = (select auth.uid())
    and workspace_mode = 'personal'
  order by created_at desc
  limit 1;

  if request_id is null then
    raise object_not_in_prerequisite_state using message = 'No personal runtime is queued for this account.';
  end if;
  if request_status <> 'failed' then
    raise object_not_in_prerequisite_state using message = 'Only a failed runtime can be retried.';
  end if;

  update public.runtime_provisioning_requests
  set status = 'pending',
      attempt_count = 0
  where id = request_id;

  -- personal_agent_setups.status is derived from runtime_instances.status by
  -- private.sync_personal_agent_setup_status(), so moving the instance off
  -- 'unhealthy' is what puts the setup row back into 'provisioning'.
  update public.runtime_instances
  set status = 'provisioning',
      updated_at = now()
  where id = target_runtime_id
    and status = 'unhealthy';
end;
$$;

revoke all on function public.retry_personal_provisioning() from public, anon;
grant execute on function public.retry_personal_provisioning() to authenticated;
