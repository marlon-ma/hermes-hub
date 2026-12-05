-- The owner's own Chrome as a browser provider.
--
-- Product direction (2026-08-08): agents drive the owner's real Chrome by
-- default — the owner watches the actual browser window, so logins and
-- sessions are the owner's own. The Steel isolated browser stays available
-- as an option ('steel'). The two providers are executed by different
-- runners: the droplet worker claims provider='steel' sessions, a local
-- companion runner on the owner's machine claims provider='agent_browser'.

alter table public.browser_sessions
  add column if not exists provider text not null default 'steel'
    check (provider in ('steel', 'agent_browser'));

alter table public.browser_actions
  add column if not exists provider text not null default 'steel'
    check (provider in ('steel', 'agent_browser'));

create index browser_sessions_provider_queue_idx
  on public.browser_sessions (provider, status, created_at)
  where status in ('queued', 'starting', 'running', 'paused', 'takeover');
create index browser_actions_provider_queue_idx
  on public.browser_actions (provider, status, created_at)
  where status in ('pending', 'running');

-- Agent-initiated session request: provider selects the executor. Defaults to
-- the owner's own Chrome.
drop function if exists private.request_browser_session_for_runtime(uuid, text, text, text, text, smallint, boolean, text);
drop function if exists public.request_browser_session_for_runtime(uuid, text, text, text, text, smallint, boolean, text);

create or replace function private.request_browser_session_for_runtime(
  target_runtime_id uuid,
  target_slug text,
  target_installation_id text,
  target_domain text,
  target_action text,
  target_action_level smallint,
  target_request_shared_live_view boolean,
  target_browser_profile_id text,
  target_provider text default 'agent_browser'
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
    or target_provider not in ('steel', 'agent_browser')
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
    request_shared_live_view, expires_at, last_action_at, provider
  ) values (
    installation.organization_id, installation.owner_user_id, installation.id,
    nullif(target_browser_profile_id, '')::uuid,
    'queued',
    normalized_domain, trim(target_action), target_action_level,
    case when nullif(target_browser_profile_id, '') is null then 'ephemeral_safe' else 'persistent_profile' end,
    target_request_shared_live_view, expiry, now(), target_provider
  ) returning id into session_id;

  insert into public.browser_session_events (
    organization_id, browser_session_id, owner_user_id, event_type, domain, summary
  ) values (
    installation.organization_id, session_id, installation.owner_user_id, 'requested', normalized_domain,
    case when target_provider = 'agent_browser'
      then 'Browser session queued in your Chrome.'
      else 'Browser session queued in the isolated browser.' end
  );
  insert into public.audit_events (
    organization_id, subject_user_id, actor_type, actor_id, event_type,
    object_type, object_id, metadata
  ) values (
    installation.organization_id, installation.owner_user_id, 'runtime',
    target_runtime_id::text, 'browser.session.requested', 'browser_session', session_id::text,
    jsonb_build_object(
      'domain', normalized_domain, 'action_level', target_action_level,
      'approval_required', false, 'source', 'agent', 'provider', target_provider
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
  target_browser_profile_id text,
  target_provider text default 'agent_browser'
)
returns uuid
language sql
security invoker
set search_path = ''
as $$
  select private.request_browser_session_for_runtime(
    target_runtime_id, target_slug, target_installation_id,
    target_domain, target_action, target_action_level,
    target_request_shared_live_view, target_browser_profile_id, target_provider
  );
$$;

-- Human-initiated session request: same shape, provider defaults to 'steel'
-- (the Hub UI's isolated-browser flow) unless the caller asks for the owner's
-- own Chrome.
drop function if exists private.request_browser_session(uuid, uuid, uuid, text, text, smallint, boolean);
drop function if exists public.request_browser_session(uuid, uuid, uuid, text, text, smallint, boolean);

create or replace function private.request_browser_session(
  target_organization_id uuid,
  target_installation_id uuid,
  target_browser_profile_id uuid,
  target_domain text,
  target_action text,
  target_action_level smallint,
  target_request_shared_live_view boolean,
  target_provider text default 'steel'
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := (select auth.uid());
  normalized_domain text;
  browser_policy public.agent_browser_policies%rowtype;
  session_id uuid;
  expiry timestamptz;
begin
  if current_user_id is null or not (select private.is_org_member(target_organization_id)) then
    raise insufficient_privilege using message = 'Active Hawala membership required.';
  end if;
  if target_action_level not between 0 and 3 or char_length(trim(target_action)) not between 1 and 160
    or target_provider not in ('steel', 'agent_browser')
  then
    raise check_violation using message = 'Invalid browser action request.';
  end if;

  select policy.* into browser_policy
  from public.agent_browser_policies as policy
  join public.agent_installations as installation on installation.id = policy.installation_id
  where policy.installation_id = target_installation_id
    and policy.organization_id = target_organization_id
    and installation.owner_user_id = current_user_id
    and installation.status in ('draft', 'active', 'paused', 'needs_auth');

  if browser_policy.id is null or not browser_policy.enabled then
    raise insufficient_privilege using message = 'Browser access is disabled for this Agent.';
  end if;
  normalized_domain := lower(
    split_part(split_part(regexp_replace(trim(target_domain), '^https?://', '', 'i'), '/', 1), ':', 1)
  );
  if not private.browser_domain_allowed(normalized_domain, browser_policy.allowed_domains) then
    raise insufficient_privilege using message = 'The requested domain is outside this Agent''s allowlist.';
  end if;
  if target_action_level > browser_policy.maximum_action_level then
    raise insufficient_privilege using message = 'The requested action exceeds this Agent''s maximum action level.';
  end if;
  if target_request_shared_live_view and not browser_policy.allow_shared_live_view then
    raise insufficient_privilege using message = 'Shared live view is disabled by the profile owner.';
  end if;
  if target_browser_profile_id is not null and not exists (
    select 1 from public.browser_profiles as profile
    where profile.id = target_browser_profile_id
      and profile.organization_id = target_organization_id
      and profile.owner_user_id = current_user_id
      and profile.owner_type = 'user'
      and profile.status <> 'revoked'
  ) then
    raise insufficient_privilege using message = 'The browser profile is not available to this employee.';
  end if;

  expiry := now() + make_interval(secs => browser_policy.max_duration_seconds);
  insert into public.browser_sessions (
    organization_id, owner_user_id, installation_id, browser_profile_id,
    status, requested_domain, requested_action, action_level, execution_mode,
    request_shared_live_view, expires_at, last_action_at, provider
  ) values (
    target_organization_id, current_user_id, target_installation_id, target_browser_profile_id,
    'queued',
    normalized_domain, trim(target_action), target_action_level,
    case when target_browser_profile_id is null then 'ephemeral_safe' else 'persistent_profile' end,
    target_request_shared_live_view, expiry, now(), target_provider
  ) returning id into session_id;

  insert into public.browser_session_events (
    organization_id, browser_session_id, owner_user_id, event_type, domain, summary
  ) values (
    target_organization_id, session_id, current_user_id, 'requested', normalized_domain,
    case when target_provider = 'agent_browser'
      then 'Browser session queued in your Chrome.'
      else 'Browser session queued.' end
  );
  insert into public.audit_events (
    organization_id, subject_user_id, actor_type, actor_id, event_type,
    object_type, object_id, metadata
  ) values (
    target_organization_id, current_user_id, 'user', current_user_id::text,
    'browser.session.requested', 'browser_session', session_id::text,
    jsonb_build_object(
      'domain', normalized_domain, 'action_level', target_action_level,
      'approval_required', false, 'source', 'hub', 'provider', target_provider
    )
  );
  return session_id;
end;
$$;

create or replace function public.request_browser_session(
  target_organization_id uuid,
  target_installation_id uuid,
  target_browser_profile_id uuid,
  target_domain text,
  target_action text,
  target_action_level smallint,
  target_request_shared_live_view boolean,
  target_provider text default 'steel'
)
returns uuid
language sql
security invoker
set search_path = ''
as $$
  select private.request_browser_session(
    target_organization_id, target_installation_id, target_browser_profile_id,
    target_domain, target_action, target_action_level,
    target_request_shared_live_view, target_provider
  );
$$;

-- Actions carry the session's provider so the two runners never fight.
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
    action, args, provider
  ) values (
    session_row.organization_id, session_row.id, session_row.owner_user_id,
    installation.id, target_action, target_args, session_row.provider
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

-- Grants: refreshed for the new signatures.
revoke all on function public.request_browser_session_for_runtime(uuid, text, text, text, text, smallint, boolean, text, text) from public, anon;
revoke all on function public.request_browser_session(uuid, uuid, uuid, text, text, smallint, boolean, text) from public, anon;
revoke all on function private.request_browser_session_for_runtime(uuid, text, text, text, text, smallint, boolean, text, text) from public, anon;
revoke all on function private.request_browser_session(uuid, uuid, uuid, text, text, smallint, boolean, text) from public, anon;
grant execute on function public.request_browser_session_for_runtime(uuid, text, text, text, text, smallint, boolean, text, text) to authenticated;
grant execute on function public.request_browser_session(uuid, uuid, uuid, text, text, smallint, boolean, text) to authenticated;
grant execute on function private.request_browser_session_for_runtime(uuid, text, text, text, text, smallint, boolean, text, text) to authenticated;
grant execute on function private.request_browser_session(uuid, uuid, uuid, text, text, smallint, boolean, text) to authenticated;
