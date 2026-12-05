-- Browser Gateway control plane. Browser credentials and cookies stay in the
-- broker volume; Postgres stores only opaque references and sanitized events.

alter table public.browser_profiles
  add column if not exists provider text not null default 'steel'
    check (provider in ('steel', 'agent_browser')),
  add column if not exists last_authenticated_at timestamptz,
  add column if not exists revoked_at timestamptz;

alter table public.browser_sessions
  drop constraint if exists browser_sessions_status_check;

alter table public.browser_sessions
  add constraint browser_sessions_status_check check (
    status in (
      'queued', 'awaiting_approval', 'starting', 'running', 'paused',
      'takeover', 'completed', 'failed', 'cancelled'
    )
  ),
  add column if not exists requested_domain text,
  add column if not exists requested_action text not null default 'browse',
  add column if not exists action_level smallint not null default 0
    check (action_level between 0 and 3),
  add column if not exists execution_mode text not null default 'ephemeral_safe'
    check (execution_mode in ('ephemeral_safe', 'persistent_profile')),
  add column if not exists request_shared_live_view boolean not null default false,
  add column if not exists approval_id uuid references public.approvals(id) on delete set null,
  add column if not exists provider_session_id text,
  add column if not exists desired_state text not null default 'running'
    check (desired_state in ('running', 'paused', 'takeover', 'cancelled')),
  add column if not exists error_code text,
  add column if not exists error_message text check (char_length(error_message) <= 1000),
  add column if not exists updated_at timestamptz not null default now();

create table public.browser_session_events (
  id bigint generated always as identity primary key,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  browser_session_id uuid not null references public.browser_sessions(id) on delete cascade,
  owner_user_id uuid not null references auth.users(id) on delete cascade,
  event_type text not null check (event_type in (
    'requested', 'approval_requested', 'approved', 'denied', 'started',
    'navigation', 'paused', 'takeover', 'resumed', 'completed', 'failed', 'cancelled'
  )),
  domain text,
  summary text not null default '' check (char_length(summary) <= 500),
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz not null default now()
);

create index browser_profiles_owner_status_idx
  on public.browser_profiles (owner_user_id, status, updated_at desc);
create index browser_sessions_worker_queue_idx
  on public.browser_sessions (status, created_at)
  where status in ('queued', 'awaiting_approval', 'starting', 'running', 'paused', 'takeover');
create index browser_sessions_approval_idx on public.browser_sessions (approval_id)
  where approval_id is not null;
create index browser_session_events_owner_idx
  on public.browser_session_events (owner_user_id, created_at desc);
create index browser_session_events_session_idx
  on public.browser_session_events (browser_session_id, created_at);

create or replace function private.browser_domain_allowed(target_domain text, rules text[])
returns boolean
language sql
immutable
set search_path = ''
as $$
  with normalized as (
    select lower(split_part(split_part(regexp_replace(trim(target_domain), '^https?://', '', 'i'), '/', 1), ':', 1)) as domain
  )
  select exists (
    select 1
    from normalized, unnest(coalesce(rules, '{}')) as item(rule)
    where lower(item.rule) = normalized.domain
      or (
        left(lower(item.rule), 2) = '*.'
        and normalized.domain <> substring(lower(item.rule) from 3)
        and normalized.domain like '%.' || substring(lower(item.rule) from 3)
      )
  );
$$;

create or replace function private.create_browser_profile(
  target_organization_id uuid,
  target_display_name text,
  target_trust_domain text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := (select auth.uid());
  profile_id uuid := gen_random_uuid();
  normalized_domain text := lower(split_part(split_part(regexp_replace(trim(target_trust_domain), '^https?://', '', 'i'), '/', 1), ':', 1));
begin
  if current_user_id is null or not (select private.is_org_member(target_organization_id)) then
    raise insufficient_privilege using message = 'Active Hawala membership required.';
  end if;
  if char_length(trim(target_display_name)) not between 1 and 80
    or normalized_domain !~ '^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$' then
    raise check_violation using message = 'Choose a valid profile name and sign-in domain.';
  end if;

  insert into public.browser_profiles (
    id, organization_id, owner_user_id, owner_type, trust_domain,
    display_name, broker_reference, provider, status
  ) values (
    profile_id, target_organization_id, current_user_id, 'user', normalized_domain,
    trim(target_display_name), 'steel-profile/' || profile_id::text, 'steel', 'needs_auth'
  );

  insert into public.audit_events (
    organization_id, subject_user_id, actor_type, actor_id, event_type,
    object_type, object_id, metadata
  ) values (
    target_organization_id, current_user_id, 'user', current_user_id::text,
    'browser.profile.created', 'browser_profile', profile_id::text,
    jsonb_build_object('trust_domain', normalized_domain)
  );
  return profile_id;
end;
$$;

create or replace function public.create_browser_profile(
  target_organization_id uuid,
  target_display_name text,
  target_trust_domain text
)
returns uuid
language sql
security invoker
set search_path = ''
as $$
  select private.create_browser_profile(target_organization_id, target_display_name, target_trust_domain);
$$;

create or replace function private.request_browser_session(
  target_organization_id uuid,
  target_installation_id uuid,
  target_browser_profile_id uuid,
  target_domain text,
  target_action text,
  target_action_level smallint,
  target_request_shared_live_view boolean
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := (select auth.uid());
  normalized_domain text := lower(split_part(split_part(regexp_replace(trim(target_domain), '^https?://', '', 'i'), '/', 1), ':', 1));
  browser_policy public.agent_browser_policies%rowtype;
  session_id uuid;
  approval_request_id uuid;
  expiry timestamptz;
begin
  if current_user_id is null or not (select private.is_org_member(target_organization_id)) then
    raise insufficient_privilege using message = 'Active Hawala membership required.';
  end if;
  if target_action_level not between 0 and 3 or char_length(trim(target_action)) not between 1 and 160 then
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
    request_shared_live_view, expires_at
  ) values (
    target_organization_id, current_user_id, target_installation_id, target_browser_profile_id,
    case when target_action_level >= 2 then 'awaiting_approval' else 'queued' end,
    normalized_domain, trim(target_action), target_action_level,
    case when target_browser_profile_id is null then 'ephemeral_safe' else 'persistent_profile' end,
    target_request_shared_live_view, expiry
  ) returning id into session_id;

  if target_action_level >= 2 then
    insert into public.approvals (
      organization_id, user_id, action, payload_digest, payload_summary, expires_at
    ) values (
      target_organization_id, current_user_id, 'browser.session.start',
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
    target_organization_id, session_id, current_user_id, 'requested', normalized_domain,
    case when approval_request_id is null then 'Browser session queued.' else 'Browser session waiting for one-time approval.' end
  );
  insert into public.audit_events (
    organization_id, subject_user_id, actor_type, actor_id, event_type,
    object_type, object_id, metadata
  ) values (
    target_organization_id, current_user_id, 'user', current_user_id::text,
    'browser.session.requested', 'browser_session', session_id::text,
    jsonb_build_object('domain', normalized_domain, 'action_level', target_action_level, 'approval_required', approval_request_id is not null)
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
  target_request_shared_live_view boolean
)
returns uuid
language sql
security invoker
set search_path = ''
as $$
  select private.request_browser_session(
    target_organization_id, target_installation_id, target_browser_profile_id,
    target_domain, target_action, target_action_level, target_request_shared_live_view
  );
$$;

create or replace function private.control_browser_session(
  target_session_id uuid,
  target_action text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := (select auth.uid());
  target_state text;
begin
  if target_action not in ('pause', 'resume', 'takeover', 'cancel') then
    raise check_violation using message = 'Unsupported browser session action.';
  end if;
  target_state := case target_action
    when 'pause' then 'paused'
    when 'resume' then 'running'
    when 'takeover' then 'takeover'
    else 'cancelled'
  end;
  update public.browser_sessions
  set desired_state = target_state, updated_at = now()
  where id = target_session_id
    and owner_user_id = current_user_id
    and status not in ('completed', 'failed', 'cancelled');
  if not found then raise insufficient_privilege using message = 'Browser session is not available.'; end if;
end;
$$;

create or replace function public.control_browser_session(target_session_id uuid, target_action text)
returns void
language sql
security invoker
set search_path = ''
as $$ select private.control_browser_session(target_session_id, target_action); $$;

revoke all on function private.browser_domain_allowed(text, text[]) from public, anon;
revoke all on function private.create_browser_profile(uuid, text, text) from public, anon;
revoke all on function private.request_browser_session(uuid, uuid, uuid, text, text, smallint, boolean) from public, anon;
revoke all on function private.control_browser_session(uuid, text) from public, anon;
revoke all on function public.create_browser_profile(uuid, text, text) from public, anon;
revoke all on function public.request_browser_session(uuid, uuid, uuid, text, text, smallint, boolean) from public, anon;
revoke all on function public.control_browser_session(uuid, text) from public, anon;
grant execute on function public.create_browser_profile(uuid, text, text) to authenticated;
grant execute on function public.request_browser_session(uuid, uuid, uuid, text, text, smallint, boolean) to authenticated;
grant execute on function public.control_browser_session(uuid, text) to authenticated;

alter table public.browser_session_events enable row level security;
create policy "users view their sanitized browser events"
on public.browser_session_events for select to authenticated
using (owner_user_id = (select auth.uid()));
grant select on public.browser_session_events to authenticated;

-- The Browser Worker writes sessions and events with the server-only service role.
-- Browser clients remain read-only and can request changes only through the RPCs above.
