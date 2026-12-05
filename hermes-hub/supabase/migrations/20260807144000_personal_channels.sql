-- Personal channels: Telegram (v1) connect/disconnect + DM pairing approvals.
--
-- Verified against the pinned image (hermes-agent:1be70d6) on the pilot,
-- read-only, 2026-08-07:
--   - `hermes pairing {list,approve,revoke,clear-pending}` exists; approve takes
--     `<platform> <request-id|code>`. The store is JSON files under
--     `{HERMES_HOME}/platforms/pairing/{platform}-pending.json` and
--     `{platform}-approved.json` (gateway/pairing.py:410-462), which the worker
--     mirrors the same way it mirrors cron's jobs.json.
--   - Telegram enables via `platforms.telegram.enabled: true` in config.yaml
--     plus `TELEGRAM_BOT_TOKEN` in the runtime home .env
--     (gateway/config.py:1838-1841 reads the env var and force-enables).
--   - Per-platform status lives in /opt/data/gateway_state.json as
--     `platforms.<name>.{state,error_code,error_message,updated_at}`.
--   - Restart: `hermes gateway restart` asks the supervised gateway to drain
--     and exit 75; the container restart policy brings it back.
--
-- Three tables:
--   personal_runtime_ops     — owner-enqueued jobs the worker executes in the
--                              container (channel connect/disconnect, pairing
--                              decisions, SOUL.md writes, skill toggles,
--                              trigger provisioning). Modeled on
--                              runtime_connection_jobs; `request` is wiped on
--                              completion by the transition trigger so a bot
--                              token never outlives the job that carried it.
--   personal_channel_state   — worker-written mirror of gateway_state.json.
--   personal_channel_pairings — worker-written mirror of the pairing store.

create table public.personal_runtime_ops (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  runtime_id uuid references public.runtime_instances(id) on delete restrict,
  op_kind text not null check (op_kind in (
    'channel_connect', 'channel_disconnect',
    'pairing_approve', 'pairing_revoke',
    'soul_write',
    'skill_toggle', 'skill_install',
    'trigger_create', 'trigger_remove', 'trigger_test'
  )),
  platform text check (platform is null or platform in (
    'telegram', 'whatsapp', 'signal', 'imessage', 'webhook'
  )),
  request jsonb not null default '{}'::jsonb,
  result jsonb not null default '{}'::jsonb,
  status text not null default 'queued'
    check (status in ('queued', 'running', 'completed', 'failed', 'cancelled')),
  claimed_by uuid references public.runtime_workers(user_id) on delete set null,
  claimed_at timestamptz,
  lease_expires_at timestamptz,
  completed_at timestamptz,
  error_code text check (error_code is null or error_code ~ '^[a-z0-9_]{1,80}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (jsonb_typeof(request) = 'object'),
  check (jsonb_typeof(result) = 'object'),
  -- Large enough for a SOUL.md rewrite (live file is ~2.5 KB; allow 64 KB of
  -- content plus envelope), small enough to stay an honest control channel.
  check (octet_length(request::text) <= 80000),
  check (octet_length(result::text) <= 20000)
);

create index personal_runtime_ops_runtime_queue_idx
  on public.personal_runtime_ops (runtime_id, status, created_at)
  where status in ('queued', 'running');

create index personal_runtime_ops_owner_idx
  on public.personal_runtime_ops (user_id, op_kind, created_at desc);

-- One in-flight operation per kind per owner: turns an accidental double-click
-- into a 409 instead of two racing config writes.
create unique index personal_runtime_ops_one_active_idx
  on public.personal_runtime_ops (user_id, op_kind)
  where status in ('queued', 'running');

-- Reuse the personal-domain runtime resolver installed with
-- runtime_connection_jobs: it only touches NEW.user_id / NEW.organization_id /
-- NEW.runtime_id, all of which this table shares.
create trigger assign_personal_op_runtime
before insert on public.personal_runtime_ops
for each row execute function private.assign_personal_connection_runtime();

create or replace function private.enforce_personal_runtime_op_transition()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.organization_id <> new.organization_id
    or old.user_id <> new.user_id
    or old.runtime_id <> new.runtime_id
    or old.op_kind <> new.op_kind
    or old.platform is distinct from new.platform
    or old.created_at <> new.created_at then
    raise insufficient_privilege using message = 'Operation identity is immutable.';
  end if;

  if old.status = 'queued' and new.status = 'running' then
    if new.claimed_by is distinct from (select auth.uid()) then
      raise insufficient_privilege using message = 'A Runtime Worker can only claim an operation for itself.';
    end if;
    new.claimed_at := now();
    new.completed_at := null;
    new.error_code := null;
    new.result := '{}'::jsonb;
  elsif old.status = 'running' and new.status in ('completed', 'failed') then
    if old.claimed_by is distinct from (select auth.uid())
      or new.claimed_by is distinct from old.claimed_by then
      raise insufficient_privilege using message = 'Only the claiming Runtime Worker can finish this operation.';
    end if;
    new.completed_at := now();
    new.lease_expires_at := null;
    -- The request dies with the job: for channel_connect it carried the bot
    -- token, and nothing downstream needs it after the worker has written it
    -- into the owner's container.
    new.request := '{}'::jsonb;
  else
    raise insufficient_privilege using message = 'Invalid operation transition.';
  end if;

  new.updated_at := now();
  return new;
end;
$$;

revoke all on function private.enforce_personal_runtime_op_transition()
  from public, anon, authenticated;

create trigger enforce_personal_runtime_op_transition
before update on public.personal_runtime_ops
for each row execute function private.enforce_personal_runtime_op_transition();

alter table public.personal_runtime_ops enable row level security;

create policy "users create their personal runtime ops"
on public.personal_runtime_ops
for insert to authenticated
with check (
  user_id = (select auth.uid())
  and (select private.is_org_member(organization_id))
);

create policy "users view their personal runtime ops"
on public.personal_runtime_ops
for select to authenticated
using (
  user_id = (select auth.uid())
  and (select private.is_org_member(organization_id))
);

create policy "workers view assigned personal runtime ops"
on public.personal_runtime_ops
for select to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)));

create policy "workers claim and finish assigned personal runtime ops"
on public.personal_runtime_ops
for update to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)))
with check (
  (select private.runtime_worker_serves_runtime(runtime_id))
  and claimed_by = (select auth.uid())
);

revoke all on public.personal_runtime_ops from public, anon, authenticated;
grant select (
  id, organization_id, user_id, runtime_id, op_kind, platform, request, result,
  status, claimed_by, claimed_at, lease_expires_at, completed_at, error_code,
  created_at, updated_at
) on public.personal_runtime_ops to authenticated;
grant insert (
  organization_id, user_id, op_kind, platform, request
) on public.personal_runtime_ops to authenticated;
grant update (
  status, claimed_by, claimed_at, lease_expires_at, completed_at,
  request, result, error_code, updated_at
) on public.personal_runtime_ops to authenticated;

-- ---------------------------------------------------------------------------
-- Channel state mirror (gateway_state.json → Hub).

create table public.personal_channel_state (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  platform text not null check (platform in (
    'telegram', 'whatsapp', 'signal', 'imessage', 'webhook', 'api_server', 'slack', 'discord'
  )),
  -- `configured` is the Hub-side intent (platforms.<name>.enabled in
  -- config.yaml); `state` is what gateway_state.json last reported.
  configured boolean not null default false,
  state text not null default 'off' check (state in (
    'off', 'starting', 'connecting', 'connected', 'error', 'stopped'
  )),
  error_code text check (error_code is null or length(error_code) <= 80),
  error_message text check (error_message is null or length(error_message) <= 500),
  reported_at timestamptz,
  synced_at timestamptz not null default now(),
  unique (runtime_id, platform)
);

create index personal_channel_state_runtime_idx
  on public.personal_channel_state (runtime_id, platform);

alter table public.personal_channel_state enable row level security;

create policy "owners read channel state for their runtime"
on public.personal_channel_state
for select to authenticated
using (
  (select private.is_org_member(organization_id))
  and exists (
    select 1 from public.runtime_instances as instance
    where instance.id = personal_channel_state.runtime_id
  )
);

create policy "assigned workers read channel state"
on public.personal_channel_state
for select to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)));

revoke all on public.personal_channel_state from public, anon, authenticated;
grant select (
  id, organization_id, runtime_id, platform, configured, state,
  error_code, error_message, reported_at, synced_at
) on public.personal_channel_state to authenticated;

-- Worker writes go through the definer only (same shape as
-- sync_runtime_agent_tasks): the serving check lives inside the function.
create or replace function public.sync_personal_channel_state(
  target_runtime_id uuid,
  target_platforms jsonb
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_organization_id uuid;
  written integer;
begin
  if not (select private.runtime_worker_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This worker does not serve that runtime.';
  end if;
  if jsonb_typeof(target_platforms) <> 'array' then
    raise check_violation using message = 'Platforms must be a JSON array.';
  end if;
  if jsonb_array_length(target_platforms) > 32 then
    raise check_violation using message = 'Too many platforms in one sync.';
  end if;

  select instance.organization_id into target_organization_id
  from public.runtime_instances as instance
  where instance.id = target_runtime_id;
  if target_organization_id is null then
    raise object_not_in_prerequisite_state using message = 'Unknown runtime.';
  end if;

  with incoming as (
    select
      entry->>'platform'                                as platform,
      coalesce((entry->>'configured')::boolean, false)  as configured,
      coalesce(nullif(entry->>'state', ''), 'off')      as state,
      nullif(entry->>'error_code', '')                  as error_code,
      nullif(entry->>'error_message', '')               as error_message,
      (entry->>'reported_at')::timestamptz              as reported_at
    from jsonb_array_elements(target_platforms) as entry
  ), written_rows as (
    insert into public.personal_channel_state (
      organization_id, runtime_id, platform, configured, state,
      error_code, error_message, reported_at, synced_at
    )
    select
      target_organization_id, target_runtime_id, incoming.platform,
      incoming.configured, incoming.state,
      left(incoming.error_code, 80), left(incoming.error_message, 500),
      incoming.reported_at, now()
    from incoming
    where incoming.platform in (
      'telegram', 'whatsapp', 'signal', 'imessage', 'webhook', 'api_server', 'slack', 'discord'
    ) and incoming.state in ('off', 'starting', 'connecting', 'connected', 'error', 'stopped')
    on conflict (runtime_id, platform) do update set
      configured = excluded.configured,
      state = excluded.state,
      error_code = excluded.error_code,
      error_message = excluded.error_message,
      reported_at = excluded.reported_at,
      synced_at = now()
    returning platform
  )
  select count(*)::integer into written from written_rows;
  return coalesce(written, 0);
end;
$$;

revoke all on function public.sync_personal_channel_state(uuid, jsonb) from public, anon;
grant execute on function public.sync_personal_channel_state(uuid, jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- Pairing mirror ({platform}-pending.json / {platform}-approved.json → Hub).
--
-- `pair_key` is the pairing code for pending requests and the platform user id
-- for approved users. `denied` is a Hub-side dismissal only: the vendored CLI
-- has no per-code deny (only `clear-pending`, which drops all codes), so a
-- denied code simply stays unapproved until the runtime expires it, and the
-- mirror remembers the dismissal so the card never re-surfaces.

create table public.personal_channel_pairings (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  -- Kept identical to personal_runtime_ops.platform (above): a pairing can
  -- only be approved via a channel_connect-style op the worker can actually
  -- execute, so this table must not accept a platform the ops table would
  -- reject (that combination used to 23514 on Approve and left the pairing
  -- permanently unapprovable — see 20260807 integration review S2).
  platform text not null check (platform in ('telegram', 'whatsapp', 'signal', 'imessage', 'webhook')),
  pair_key text not null check (length(pair_key) between 1 and 128),
  handle text check (handle is null or length(handle) <= 128),
  status text not null default 'pending'
    check (status in ('pending', 'approved', 'denied', 'revoked', 'expired')),
  requested_at timestamptz,
  resolved_at timestamptz,
  synced_at timestamptz not null default now(),
  unique (runtime_id, platform, pair_key)
);

create index personal_channel_pairings_runtime_idx
  on public.personal_channel_pairings (runtime_id, status, synced_at desc);

alter table public.personal_channel_pairings enable row level security;

create policy "owners read pairings for their runtime"
on public.personal_channel_pairings
for select to authenticated
using (
  (select private.is_org_member(organization_id))
  and exists (
    select 1 from public.runtime_instances as instance
    where instance.id = personal_channel_pairings.runtime_id
  )
);

create policy "assigned workers read pairings"
on public.personal_channel_pairings
for select to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)));

revoke all on public.personal_channel_pairings from public, anon, authenticated;
grant select (
  id, organization_id, runtime_id, platform, pair_key, handle, status,
  requested_at, resolved_at, synced_at
) on public.personal_channel_pairings to authenticated;

create or replace function public.sync_personal_channel_pairings(
  target_runtime_id uuid,
  target_platform text,
  target_entries jsonb
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_organization_id uuid;
  seen_keys text[];
  written integer;
begin
  if not (select private.runtime_worker_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This worker does not serve that runtime.';
  end if;
  if target_platform not in ('telegram', 'whatsapp', 'signal', 'discord', 'slack') then
    raise check_violation using message = 'Unsupported pairing platform.';
  end if;
  if jsonb_typeof(target_entries) <> 'array' then
    raise check_violation using message = 'Pairing entries must be a JSON array.';
  end if;
  if jsonb_array_length(target_entries) > 200 then
    raise check_violation using message = 'Too many pairing entries in one sync.';
  end if;

  select instance.organization_id into target_organization_id
  from public.runtime_instances as instance
  where instance.id = target_runtime_id;
  if target_organization_id is null then
    raise object_not_in_prerequisite_state using message = 'Unknown runtime.';
  end if;

  with incoming as (
    select
      entry->>'pair_key'                       as pair_key,
      nullif(entry->>'handle', '')             as handle,
      coalesce(nullif(entry->>'status', ''), 'pending') as status,
      (entry->>'requested_at')::timestamptz    as requested_at
    from jsonb_array_elements(target_entries) as entry
  ), written_rows as (
    insert into public.personal_channel_pairings (
      organization_id, runtime_id, platform, pair_key, handle, status,
      requested_at, synced_at
    )
    select
      target_organization_id, target_runtime_id, target_platform,
      left(incoming.pair_key, 128), left(incoming.handle, 128), incoming.status,
      incoming.requested_at, now()
    from incoming
    where incoming.pair_key is not null
      and incoming.status in ('pending', 'approved')
    on conflict (runtime_id, platform, pair_key) do update set
      handle = coalesce(excluded.handle, public.personal_channel_pairings.handle),
      -- A Hub-side denial outlives the runtime still listing the code as
      -- pending; approval reported by the runtime always wins.
      status = case
        when public.personal_channel_pairings.status = 'denied'
          and excluded.status = 'pending'
        then 'denied'
        else excluded.status
      end,
      requested_at = coalesce(excluded.requested_at, public.personal_channel_pairings.requested_at),
      resolved_at = case
        when excluded.status = 'approved' and public.personal_channel_pairings.status <> 'approved'
        then now()
        else public.personal_channel_pairings.resolved_at
      end,
      synced_at = now()
    returning pair_key
  )
  select array_agg(pair_key), count(*)::integer into seen_keys, written from written_rows;

  -- A pending code the runtime no longer lists (and that was never approved or
  -- denied here) has expired container-side.
  update public.personal_channel_pairings
  set status = 'expired', resolved_at = now(), synced_at = now()
  where runtime_id = target_runtime_id
    and platform = target_platform
    and status = 'pending'
    and pair_key <> all(coalesce(seen_keys, array[]::text[]));

  -- An approved user the runtime no longer lists was revoked container-side.
  update public.personal_channel_pairings
  set status = 'revoked', resolved_at = now(), synced_at = now()
  where runtime_id = target_runtime_id
    and platform = target_platform
    and status = 'approved'
    and pair_key <> all(coalesce(seen_keys, array[]::text[]));

  return coalesce(written, 0);
end;
$$;

revoke all on function public.sync_personal_channel_pairings(uuid, text, jsonb) from public, anon;
grant execute on function public.sync_personal_channel_pairings(uuid, text, jsonb) to authenticated;

-- The Hub marks a pending code denied without a runtime round-trip (there is
-- no CLI verb for it); definer so the owner needs no UPDATE grant on the table.
create or replace function public.deny_personal_channel_pairing(
  target_pairing_id uuid
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  pairing record;
begin
  select * into pairing
  from public.personal_channel_pairings
  where id = target_pairing_id;
  if pairing is null then
    raise object_not_in_prerequisite_state using message = 'Unknown pairing request.';
  end if;
  if not exists (
    select 1 from public.runtime_instances as instance
    where instance.id = pairing.runtime_id
      and instance.user_id = (select auth.uid())
      and instance.workspace_mode = 'personal'
  ) then
    raise insufficient_privilege using message = 'Only the runtime owner can deny a pairing request.';
  end if;
  if pairing.status <> 'pending' then
    raise object_not_in_prerequisite_state using message = 'Only a pending request can be denied.';
  end if;
  update public.personal_channel_pairings
  set status = 'denied', resolved_at = now(), synced_at = now()
  where id = target_pairing_id;
end;
$$;

revoke all on function public.deny_personal_channel_pairing(uuid) from public, anon;
grant execute on function public.deny_personal_channel_pairing(uuid) to authenticated;
