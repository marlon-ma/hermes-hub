-- Agent-driven browser execution.
--
-- The Browser Worker already starts and controls Steel sessions from
-- browser_sessions. This migration adds the missing "driver" half:
--
--   * browser_actions — a per-session action queue the worker executes
--     (navigate / click / type / screenshot / extract / scroll / wait) and
--     writes results back to;
--   * runtime-scoped RPCs — a Personal runtime's agent-registry sidecar (which
--     holds a Supabase credential pinned to exactly one runtime) can request
--     sessions and enqueue actions without ever holding browser credentials;
--   * last_action_at — an idle heartbeat so the worker can release a session
--     nobody is driving anymore.
--
-- Security model stays the same: the worker re-checks the agent's browser
-- policy server-side on every enqueue (domain allowlist, action level,
-- session ownership), and the allowlist CONNECT proxy remains the egress
-- boundary no action can bypass.

-- 1. Idle heartbeat on browser_sessions.
alter table public.browser_sessions
  add column if not exists last_action_at timestamptz;

-- 2. Action lifecycle events on the audit rail.
alter table public.browser_session_events
  drop constraint if exists browser_session_events_event_type_check;

alter table public.browser_session_events
  add constraint browser_session_events_event_type_check check (
    event_type in (
      'requested', 'approval_requested', 'approved', 'denied', 'started',
      'navigation', 'paused', 'takeover', 'resumed', 'completed', 'failed',
      'cancelled', 'action_requested', 'action_started', 'action_succeeded',
      'action_failed', 'action_denied', 'idle_timeout'
    )
  );

-- 3. Per-session action queue (worker-executed, results owner-scoped).
create table public.browser_actions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  browser_session_id uuid not null references public.browser_sessions(id) on delete cascade,
  owner_user_id uuid not null references auth.users(id) on delete cascade,
  installation_id uuid not null references public.agent_installations(id) on delete cascade,
  action text not null check (action in (
    'navigate', 'click', 'type', 'screenshot', 'extract', 'scroll', 'wait'
  )),
  args jsonb not null default '{}'::jsonb check (jsonb_typeof(args) = 'object'),
  status text not null default 'pending'
    check (status in ('pending', 'running', 'succeeded', 'failed', 'denied')),
  result jsonb not null default '{}'::jsonb
    check (jsonb_typeof(result) = 'object' and octet_length(result::text) <= 1048576),
  error_code text,
  error_message text check (char_length(error_message) <= 1000),
  created_at timestamptz not null default now(),
  started_at timestamptz,
  completed_at timestamptz,
  updated_at timestamptz not null default now()
);

create index browser_actions_worker_queue_idx
  on public.browser_actions (status, created_at)
  where status in ('pending', 'running');
create index browser_actions_session_idx
  on public.browser_actions (browser_session_id, created_at desc);
create index browser_actions_owner_idx
  on public.browser_actions (owner_user_id, created_at desc);

-- The worker writes execution state only (the same intent/execution split the
-- browser_sessions column grants enforce): status/result/error/timestamps.
revoke all on public.browser_actions from authenticated;
grant select on public.browser_actions to authenticated;
grant update (
  status,
  result,
  error_code,
  error_message,
  started_at,
  completed_at,
  updated_at
) on public.browser_actions to authenticated;

alter table public.browser_actions enable row level security;
create policy "users view their own browser action results"
on public.browser_actions for select to authenticated
using (owner_user_id = (select auth.uid()));
create policy "browser worker reads action queue"
on public.browser_actions for select to authenticated
using ((select private.is_browser_worker()));
create policy "browser worker updates actions"
on public.browser_actions for update to authenticated
using ((select private.is_browser_worker()))
with check ((select private.is_browser_worker()));

-- 4. The worker's browser_sessions update grant grows last_action_at.
revoke update on public.browser_sessions from authenticated;
grant update (
  status,
  provider_session_id,
  live_view_reference,
  started_at,
  completed_at,
  error_code,
  error_message,
  last_action_at,
  updated_at
) on public.browser_sessions to authenticated;

-- 5. Resolve the installation a runtime may drive. A registrar credential is
-- pinned to exactly one runtime (private.registrar_serves_runtime), and an
-- installation names both the runtime and the owner, so a session requested
-- through this path is always owned by the runtime's human and scoped to one
-- of its Agents.
create or replace function private.resolve_runtime_installation(
  target_runtime_id uuid,
  target_slug text,
  target_installation_id text
)
returns public.agent_installations
language plpgsql
security definer
set search_path = ''
as $$
declare
  installation public.agent_installations%rowtype;
  scoped_slug text;
begin
  if not (select private.registrar_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This registrar is not authorized for that runtime.';
  end if;

  if target_installation_id is not null
    and trim(target_installation_id) <> ''
    and target_installation_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
  then
    raise check_violation using message = 'Installation id is invalid.';
  end if;

  select * into installation
  from public.agent_installations
  where id = coalesce(
      nullif(trim(target_installation_id), '')::uuid,
      '00000000-0000-0000-0000-000000000000'::uuid
    )
    and runtime_id = target_runtime_id;

  if installation.id is null and nullif(trim(coalesce(target_slug, '')), '') is not null then
    scoped_slug := left(trim(target_slug), 53) || '-' || left(replace(target_runtime_id::text, '-', ''), 8);
    select * into installation
    from public.agent_installations as inst
    join public.agent_definitions as definition on definition.id = inst.agent_definition_id
    where inst.runtime_id = target_runtime_id
      and (definition.slug = trim(target_slug) or definition.slug = scoped_slug)
    order by inst.created_at
    limit 1;
  end if;

  if installation.id is null then
    raise insufficient_privilege using message = 'No browser-enabled Agent is installed on this runtime.';
  end if;
  return installation;
end;
$$;

-- 6. Agent-side session request. Mirrors public.request_browser_session but
-- authorizes the caller as a runtime registrar instead of the session owner.
create or replace function private.request_browser_session_for_runtime(
  target_runtime_id uuid,
  target_slug text,
  target_installation_id text,
  target_domain text,
  target_action text,
  target_action_level smallint,
  target_request_shared_live_view boolean,
  target_browser_profile_id text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  installation public.agent_installations%rowtype;
  browser_policy public.agent_browser_policies%rowtype;
  normalized_domain text;
  session_id uuid;
  approval_request_id uuid;
  expiry timestamptz;
begin
  installation := private.resolve_runtime_installation(
    target_runtime_id, target_slug, target_installation_id
  );
  normalized_domain := lower(
    split_part(split_part(regexp_replace(trim(target_domain), '^https?://', '', 'i'), '/', 1), ':', 1)
  );
  if target_action_level not between 0 and 3
    or char_length(trim(target_action)) not between 1 and 160
    or normalized_domain !~ '^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$'
  then
    raise check_violation using message = 'Invalid browser action request.';
  end if;

  select policy.* into browser_policy
  from public.agent_browser_policies as policy
  where policy.installation_id = installation.id;

  if browser_policy.id is null or not browser_policy.enabled then
    raise insufficient_privilege using message = 'Browser access is disabled for this Agent.';
  end if;
  if not private.browser_domain_allowed(normalized_domain, browser_policy.allowed_domains) then
    raise insufficient_privilege using message = 'The requested domain is outside this Agent''s allowlist.';
  end if;
  if target_action_level > browser_policy.maximum_action_level then
    raise insufficient_privilege using message = 'The requested action exceeds this Agent''s maximum action level.';
  end if;
  if target_request_shared_live_view and not browser_policy.allow_shared_live_view then
    raise insufficient_privilege using message = 'Shared live view is disabled by the profile owner.';
  end if;
  if target_browser_profile_id is not null
    and trim(target_browser_profile_id) <> ''
    and target_browser_profile_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
  then
    raise check_violation using message = 'Browser profile id is invalid.';
  end if;
  if target_browser_profile_id is not null
    and trim(target_browser_profile_id) <> ''
    and not exists (
    select 1 from public.browser_profiles as profile
    where profile.id = target_browser_profile_id::uuid
      and profile.organization_id = installation.organization_id
      and profile.owner_user_id = installation.owner_user_id
      and profile.owner_type = 'user'
      and profile.status <> 'revoked'
    )
  then
    raise insufficient_privilege using message = 'The browser profile is not available to this Agent.';
  end if;

  expiry := now() + make_interval(secs => browser_policy.max_duration_seconds);
  insert into public.browser_sessions (
    organization_id, owner_user_id, installation_id, browser_profile_id,
    status, requested_domain, requested_action, action_level, execution_mode,
    request_shared_live_view, expires_at, last_action_at
  ) values (
    installation.organization_id, installation.owner_user_id, installation.id,
    nullif(target_browser_profile_id, '')::uuid,
    case when target_action_level >= 2 then 'awaiting_approval' else 'queued' end,
    normalized_domain, trim(target_action), target_action_level,
    case when nullif(target_browser_profile_id, '') is null then 'ephemeral_safe' else 'persistent_profile' end,
    target_request_shared_live_view, expiry, now()
  ) returning id into session_id;

  if target_action_level >= 2 then
    insert into public.approvals (
      organization_id, user_id, action, payload_digest, payload_summary, expires_at
    ) values (
      installation.organization_id, installation.owner_user_id, 'browser.session.start',
      encode(extensions.digest(convert_to(session_id::text || ':' || normalized_domain || ':' || trim(target_action), 'UTF8'), 'sha256'), 'hex'),
      jsonb_build_object(
        'browser_session_id', session_id,
        'domain', normalized_domain,
        'action', trim(target_action),
        'action_level', target_action_level
      ),
      least(expiry, now() + interval '15 minutes')
    ) returning id into approval_request_id;
    update public.browser_sessions set approval_id = approval_request_id where id = session_id;
  end if;

  insert into public.browser_session_events (
    organization_id, browser_session_id, owner_user_id, event_type, domain, summary
  ) values (
    installation.organization_id, session_id, installation.owner_user_id, 'requested', normalized_domain,
    case when approval_request_id is null then 'Browser session queued by the Agent.' else 'Browser session waiting for one-time approval.' end
  );
  insert into public.audit_events (
    organization_id, subject_user_id, actor_type, actor_id, event_type,
    object_type, object_id, metadata
  ) values (
    installation.organization_id, installation.owner_user_id, 'runtime',
    target_runtime_id::text, 'browser.session.requested', 'browser_session', session_id::text,
    jsonb_build_object(
      'domain', normalized_domain, 'action_level', target_action_level,
      'approval_required', approval_request_id is not null, 'source', 'agent'
    )
  );
  return session_id;
end;
$$;

create or replace function public.request_browser_session_for_runtime(
  target_runtime_id uuid,
  target_slug text,
  target_installation_id text,
  target_domain text,
  target_action text,
  target_action_level smallint,
  target_request_shared_live_view boolean,
  target_browser_profile_id text
)
returns uuid
language sql
security invoker
set search_path = ''
as $$
  select private.request_browser_session_for_runtime(
    target_runtime_id, target_slug, target_installation_id,
    target_domain, target_action, target_action_level,
    target_request_shared_live_view, target_browser_profile_id
  );
$$;

-- 7. Agent-side action enqueue. Every check below re-runs server-side at
-- enqueue time — the worker trusts the queue, not the caller.
create or replace function private.request_browser_action(
  target_runtime_id uuid,
  target_slug text,
  target_installation_id text,
  target_session_id text,
  target_action text,
  target_args jsonb
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  installation public.agent_installations%rowtype;
  browser_policy public.agent_browser_policies%rowtype;
  session_row public.browser_sessions%rowtype;
  required_level smallint;
  action_id uuid;
  navigate_url text;
  navigate_host text;
  selector text;
  wait_ms integer;
begin
  installation := private.resolve_runtime_installation(
    target_runtime_id, target_slug, target_installation_id
  );
  if target_session_id is null
    or target_session_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
  then
    raise check_violation using message = 'Browser session id is invalid.';
  end if;
  if target_args is null or jsonb_typeof(target_args) <> 'object'
    or octet_length(target_args::text) > 16384
  then
    raise check_violation using message = 'Browser action arguments are invalid.';
  end if;

  select * into session_row
  from public.browser_sessions
  where id = target_session_id::uuid;
  if session_row.id is null or session_row.installation_id <> installation.id then
    raise insufficient_privilege using message = 'This Agent does not own that browser session.';
  end if;
  if session_row.status <> 'running' then
    raise object_not_in_prerequisite_state using message = 'The browser session is not running.';
  end if;
  if session_row.expires_at <= now() then
    raise object_not_in_prerequisite_state using message = 'The browser session has expired.';
  end if;

  select policy.* into browser_policy
  from public.agent_browser_policies as policy
  where policy.installation_id = installation.id;
  if browser_policy.id is null or not browser_policy.enabled then
    raise insufficient_privilege using message = 'Browser access is disabled for this Agent.';
  end if;

  required_level := case target_action
    when 'click' then 2
    when 'type' then 2
    when 'navigate' then 1
    else 0
  end;
  if target_action not in ('navigate', 'click', 'type', 'screenshot', 'extract', 'scroll', 'wait') then
    raise check_violation using message = 'Unsupported browser action.';
  end if;
  if required_level > session_row.action_level then
    raise insufficient_privilege using message = 'This browser session is not approved for that action level.';
  end if;
  if required_level > browser_policy.maximum_action_level then
    raise insufficient_privilege using message = 'The action exceeds this Agent''s maximum action level.';
  end if;

  if target_action = 'navigate' then
    navigate_url := trim(coalesce(target_args ->> 'url', ''));
    if navigate_url !~ '^https?://' then
      raise check_violation using message = 'navigate requires an absolute http(s) url.';
    end if;
    navigate_host := lower(split_part(split_part(regexp_replace(navigate_url, '^https?://', '', 'i'), '/', 1), ':', 1));
    if not private.browser_domain_allowed(navigate_host, browser_policy.allowed_domains) then
      raise insufficient_privilege using message = 'The navigation target is outside this Agent''s allowlist.';
    end if;
  end if;
  if target_action in ('click', 'type') then
    selector := trim(coalesce(target_args ->> 'selector', ''));
    if char_length(selector) not between 1 and 500 then
      raise check_violation using message = 'A CSS selector between 1 and 500 characters is required.';
    end if;
  end if;
  if target_action = 'type' then
    if char_length(coalesce(target_args ->> 'text', '')) > 20000 then
      raise check_violation using message = 'Typed text is too large.';
    end if;
  end if;
  if target_action = 'extract' then
    selector := trim(coalesce(target_args ->> 'selector', ''));
    if char_length(selector) > 500 then
      raise check_violation using message = 'The CSS selector is too large.';
    end if;
  end if;
  if target_action = 'scroll' then
    if coalesce(target_args ->> 'direction', '') not in ('up', 'down', 'top', 'bottom') then
      raise check_violation using message = 'scroll direction must be up, down, top or bottom.';
    end if;
  end if;
  if target_action = 'wait' then
    begin
      wait_ms := (target_args ->> 'ms')::integer;
    exception when others then
      raise check_violation using message = 'wait requires an integer ms value.';
    end;
    if wait_ms is null or wait_ms < 0 or wait_ms > 30000 then
      raise check_violation using message = 'wait ms must be between 0 and 30000.';
    end if;
  end if;

  insert into public.browser_actions (
    organization_id, browser_session_id, owner_user_id, installation_id,
    action, args
  ) values (
    session_row.organization_id, session_row.id, session_row.owner_user_id,
    installation.id, target_action, target_args
  ) returning id into action_id;

  insert into public.browser_session_events (
    organization_id, browser_session_id, owner_user_id, event_type, domain, summary
  ) values (
    session_row.organization_id, session_row.id, session_row.owner_user_id,
    'action_requested', session_row.requested_domain,
    case when target_action = 'navigate' then 'Action queued: navigate ' || navigate_url else 'Action queued: ' || target_action end
  );
  return action_id;
end;
$$;

create or replace function public.request_browser_action(
  target_runtime_id uuid,
  target_slug text,
  target_installation_id text,
  target_session_id text,
  target_action text,
  target_args jsonb
)
returns uuid
language sql
security invoker
set search_path = ''
as $$
  select private.request_browser_action(
    target_runtime_id, target_slug, target_installation_id,
    target_session_id, target_action, target_args
  );
$$;

-- 8. Result polling RPCs for the runtime sidecar.
create or replace function private.browser_action_status(
  target_runtime_id uuid,
  target_action_id text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  result_row public.browser_actions%rowtype;
begin
  if target_action_id is null
    or target_action_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
  then
    raise check_violation using message = 'Action id is invalid.';
  end if;
  select * into result_row
  from public.browser_actions as action
  join public.agent_installations as installation on installation.id = action.installation_id
  where action.id = target_action_id::uuid
    and installation.runtime_id = target_runtime_id;
  if result_row.id is null then
    raise insufficient_privilege using message = 'This runtime does not own that browser action.';
  end if;
  return jsonb_build_object(
    'id', result_row.id,
    'action', result_row.action,
    'status', result_row.status,
    'result', result_row.result,
    'error_code', result_row.error_code,
    'error_message', result_row.error_message,
    'created_at', result_row.created_at,
    'started_at', result_row.started_at,
    'completed_at', result_row.completed_at
  );
end;
$$;

create or replace function public.browser_action_status(
  target_runtime_id uuid,
  target_action_id text
)
returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select private.browser_action_status(target_runtime_id, target_action_id);
$$;

create or replace function private.browser_session_status_for_runtime(
  target_runtime_id uuid,
  target_session_id text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  session_row public.browser_sessions%rowtype;
  events jsonb;
begin
  if target_session_id is null
    or target_session_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
  then
    raise check_violation using message = 'Browser session id is invalid.';
  end if;
  select * into session_row
  from public.browser_sessions as session
  join public.agent_installations as installation on installation.id = session.installation_id
  where session.id = target_session_id::uuid
    and installation.runtime_id = target_runtime_id;
  if session_row.id is null then
    raise insufficient_privilege using message = 'This runtime does not own that browser session.';
  end if;
  select coalesce(jsonb_agg(row_to_json(event) order by event.created_at desc), '[]'::jsonb) into events
  from (
    select event_type, domain, summary, created_at
    from public.browser_session_events
    where browser_session_id = session_row.id
    order by created_at desc
    limit 10
  ) as event;
  return jsonb_build_object(
    'session', row_to_json(session_row),
    'events', events
  );
end;
$$;

create or replace function public.browser_session_status_for_runtime(
  target_runtime_id uuid,
  target_session_id text
)
returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select private.browser_session_status_for_runtime(target_runtime_id, target_session_id);
$$;

-- 9. Grants. Everything is execute-only through the public wrappers; the
-- registrar's own rows are already scoped by runtime_agent_registrars.
revoke all on function private.resolve_runtime_installation(uuid, text, text) from public, anon;
revoke all on function private.request_browser_session_for_runtime(uuid, text, text, text, text, smallint, boolean, text) from public, anon;
revoke all on function private.request_browser_action(uuid, text, text, text, text, jsonb) from public, anon;
revoke all on function private.browser_action_status(uuid, text) from public, anon;
revoke all on function private.browser_session_status_for_runtime(uuid, text) from public, anon;
revoke all on function public.request_browser_session_for_runtime(uuid, text, text, text, text, smallint, boolean, text) from public, anon;
revoke all on function public.request_browser_action(uuid, text, text, text, text, jsonb) from public, anon;
revoke all on function public.browser_action_status(uuid, text) from public, anon;
revoke all on function public.browser_session_status_for_runtime(uuid, text) from public, anon;

grant execute on function public.request_browser_session_for_runtime(uuid, text, text, text, text, smallint, boolean, text) to authenticated;
grant execute on function public.request_browser_action(uuid, text, text, text, text, jsonb) to authenticated;
grant execute on function public.browser_action_status(uuid, text) to authenticated;
grant execute on function public.browser_session_status_for_runtime(uuid, text) to authenticated;

-- 10. Private definer functions must be executable by the INVOKER of the
-- public wrappers above (and of the pre-existing browser RPCs). The wrappers
-- are `security invoker`, so without this grant the call chain dies with
-- "permission denied for function" at the private hop — the exact latent bug
-- that made the original browser control plane 42501 from day one
-- (20260806031110 revoked PUBLIC execute on private.request_browser_session
-- but never re-granted it). The private functions remain unreachable through
-- PostgREST (private schema is not in db_schema) and still run their own
-- authorization checks (is_org_member / registrar_serves_runtime).
grant execute on function private.create_browser_profile(uuid, text, text) to authenticated;
grant execute on function private.request_browser_session(uuid, uuid, uuid, text, text, smallint, boolean) to authenticated;
grant execute on function private.control_browser_session(uuid, text) to authenticated;
grant execute on function private.request_browser_session_for_runtime(uuid, text, text, text, text, smallint, boolean, text) to authenticated;
grant execute on function private.request_browser_action(uuid, text, text, text, text, jsonb) to authenticated;
grant execute on function private.browser_action_status(uuid, text) to authenticated;
grant execute on function private.browser_session_status_for_runtime(uuid, text) to authenticated;
