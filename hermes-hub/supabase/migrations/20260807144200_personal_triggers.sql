-- Event triggers: "when X happens, run this" on the personal runtime.
--
-- Reality (verified read-only on the pilot, 2026-08-07): the vendored runtime
-- ships a real webhook subsystem — `hermes webhook subscribe <name> --events …
-- --prompt …` persists to {HERMES_HOME}/webhook_subscriptions.json (hot
-- reloaded), and the gateway's webhook platform serves /webhooks/<name> from an
-- in-container aiohttp server once `platforms.webhook.enabled: true`. But the
-- container publishes only the profile-API port to the host loopback, so
-- external events can never reach that server directly.
--
-- So delivery is relayed: the Hub exposes a public ingress route which
-- validates a per-trigger secret and enqueues a `personal_trigger_fires` row;
-- the worker claims it and replays the payload into the container with
-- `hermes webhook test <name> --payload …` — the same code path a local test
-- uses, which runs the subscription's prompt through the agent.
--
-- The trigger definition rows are owner-managed; provisioning/removal runs
-- through personal_runtime_ops (trigger_create / trigger_remove / trigger_test).

create table public.personal_triggers (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  runtime_id uuid references public.runtime_instances(id) on delete restrict,
  name text not null check (name ~ '^[a-z0-9][a-z0-9-]{1,47}$'),
  -- Comma-separated event types the gateway subscription filters on
  -- (`--events`); empty means accept everything posted to the route.
  events text not null default '' check (length(events) <= 200),
  instruction text not null check (length(instruction) between 1 and 4000),
  -- sha256 hex of the Hub ingress secret. The plaintext is shown once at
  -- creation and never stored; the gateway keeps its own HMAC secret inside
  -- the container and it never leaves.
  secret_hash text not null check (secret_hash ~ '^[0-9a-f]{64}$'),
  status text not null default 'pending' check (status in (
    'pending', 'active', 'disabled', 'error', 'removing'
  )),
  error_code text check (error_code is null or error_code ~ '^[a-z0-9_]{1,80}$'),
  last_fired_at timestamptz,
  last_fire_status text check (last_fire_status is null or last_fire_status in ('ok', 'failed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, name)
);

create index personal_triggers_runtime_idx
  on public.personal_triggers (runtime_id, status);

create trigger assign_personal_trigger_runtime
before insert on public.personal_triggers
for each row execute function private.assign_personal_connection_runtime();

alter table public.personal_triggers enable row level security;

create policy "users manage their triggers"
on public.personal_triggers
for select to authenticated
using (user_id = (select auth.uid()) and (select private.is_org_member(organization_id)));

create policy "users create their triggers"
on public.personal_triggers
for insert to authenticated
with check (user_id = (select auth.uid()) and (select private.is_org_member(organization_id)));

create policy "users update their triggers"
on public.personal_triggers
for update to authenticated
using (user_id = (select auth.uid()))
with check (user_id = (select auth.uid()));

create policy "users delete their triggers"
on public.personal_triggers
for delete to authenticated
using (user_id = (select auth.uid()));

create policy "workers read triggers for their runtimes"
on public.personal_triggers
for select to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)));

revoke all on public.personal_triggers from public, anon, authenticated;
grant select (
  id, organization_id, user_id, runtime_id, name, events, instruction,
  status, error_code, last_fired_at, last_fire_status, created_at, updated_at
) on public.personal_triggers to authenticated;
grant insert (
  organization_id, user_id, name, events, instruction, secret_hash
) on public.personal_triggers to authenticated;
-- Owners toggle disabled/pending; the worker flips pending→active/error and
-- stamps fire results through the definer below, not through a table grant.
grant update (status, updated_at) on public.personal_triggers to authenticated;
grant delete on public.personal_triggers to authenticated;

-- Worker-side status updates (provisioning outcome + fire results).
create or replace function public.report_personal_trigger_status(
  target_trigger_id uuid,
  target_status text,
  target_error_code text default null,
  target_fire_status text default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  trigger_runtime_id uuid;
begin
  select runtime_id into trigger_runtime_id
  from public.personal_triggers
  where id = target_trigger_id;
  if trigger_runtime_id is null then
    raise object_not_in_prerequisite_state using message = 'Unknown trigger.';
  end if;
  if not (select private.runtime_worker_serves_runtime(trigger_runtime_id)) then
    raise insufficient_privilege using message = 'This worker does not serve that runtime.';
  end if;
  if target_status is not null and target_status not in ('active', 'error', 'pending') then
    raise check_violation using message = 'Invalid trigger status.';
  end if;
  if target_error_code is not null and target_error_code !~ '^[a-z0-9_]{1,80}$' then
    raise check_violation using message = 'Invalid trigger error code.';
  end if;
  if target_fire_status is not null and target_fire_status not in ('ok', 'failed') then
    raise check_violation using message = 'Invalid fire status.';
  end if;

  update public.personal_triggers
  set
    status = coalesce(target_status, status),
    error_code = target_error_code,
    last_fired_at = case when target_fire_status is not null then now() else last_fired_at end,
    last_fire_status = coalesce(target_fire_status, last_fire_status),
    updated_at = now()
  where id = target_trigger_id;
end;
$$;

revoke all on function public.report_personal_trigger_status(uuid, text, text, text) from public, anon;
grant execute on function public.report_personal_trigger_status(uuid, text, text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- Inbound fires. Rows are created only through the definer RPC below, which
-- validates the per-trigger secret — the ingress route calls it with the
-- publishable key and no user session.

create table public.personal_trigger_fires (
  id uuid primary key default gen_random_uuid(),
  trigger_id uuid not null references public.personal_triggers(id) on delete cascade,
  runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  payload jsonb not null default '{}'::jsonb,
  status text not null default 'queued'
    check (status in ('queued', 'running', 'delivered', 'failed')),
  claimed_by uuid references public.runtime_workers(user_id) on delete set null,
  lease_expires_at timestamptz,
  error_code text check (error_code is null or error_code ~ '^[a-z0-9_]{1,80}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (jsonb_typeof(payload) = 'object'),
  -- The spec's inbound cap; the route returns 413 above this.
  check (octet_length(payload::text) <= 262144)
);

create index personal_trigger_fires_queue_idx
  on public.personal_trigger_fires (runtime_id, status, created_at)
  where status in ('queued', 'running');

alter table public.personal_trigger_fires enable row level security;

create policy "owners read fires for their triggers"
on public.personal_trigger_fires
for select to authenticated
using (
  exists (
    select 1 from public.personal_triggers as trig
    where trig.id = personal_trigger_fires.trigger_id
      and trig.user_id = (select auth.uid())
  )
);

create policy "workers read fires for their runtimes"
on public.personal_trigger_fires
for select to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)));

create policy "workers claim and finish fires"
on public.personal_trigger_fires
for update to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)))
with check (
  (select private.runtime_worker_serves_runtime(runtime_id))
  and claimed_by = (select auth.uid())
);

revoke all on public.personal_trigger_fires from public, anon, authenticated;
grant select (
  id, trigger_id, runtime_id, payload, status, claimed_by, lease_expires_at,
  error_code, created_at, updated_at
) on public.personal_trigger_fires to authenticated;
grant update (
  status, claimed_by, lease_expires_at, payload, error_code, updated_at
) on public.personal_trigger_fires to authenticated;

create or replace function public.enqueue_personal_trigger_fire(
  target_trigger_id uuid,
  target_secret text,
  target_payload jsonb
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  trig record;
  fire_id uuid;
  queued_count integer;
begin
  -- Constant-shape lookup + hash compare; reveals nothing about which part
  -- failed. The route maps this single error to 404.
  select * into trig
  from public.personal_triggers
  where id = target_trigger_id;
  if trig is null
    or trig.secret_hash <> encode(extensions.digest(coalesce(target_secret, ''), 'sha256'), 'hex')
  then
    raise insufficient_privilege using message = 'Unknown trigger or bad secret.';
  end if;
  if trig.status <> 'active' then
    raise object_not_in_prerequisite_state using message = 'Trigger is not active.';
  end if;
  if trig.runtime_id is null then
    raise object_not_in_prerequisite_state using message = 'Trigger has no runtime.';
  end if;
  if target_payload is null or jsonb_typeof(target_payload) <> 'object' then
    raise check_violation using message = 'Payload must be a JSON object.';
  end if;
  if octet_length(target_payload::text) > 262144 then
    raise program_limit_exceeded using message = 'Payload too large.';
  end if;

  -- Backpressure: an ingress storm queues at most 30 fires per trigger.
  select count(*) into queued_count
  from public.personal_trigger_fires
  where trigger_id = target_trigger_id
    and status in ('queued', 'running');
  if queued_count >= 30 then
    raise program_limit_exceeded using message = 'Too many queued fires for this trigger.';
  end if;

  insert into public.personal_trigger_fires (trigger_id, runtime_id, payload)
  values (target_trigger_id, trig.runtime_id, target_payload)
  returning id into fire_id;
  return fire_id;
end;
$$;

revoke all on function public.enqueue_personal_trigger_fire(uuid, text, jsonb) from public;
grant execute on function public.enqueue_personal_trigger_fire(uuid, text, jsonb) to anon, authenticated;
