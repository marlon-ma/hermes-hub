-- Browser control in full-trust mode.
--
-- RENAMED 2026-08-25 from 20260808000006_unrestricted_browser_default.sql.
-- Migrations here are append-only and never edited; this rename is the one
-- justified exception, because the original could never be applied at all:
-- version 20260808000006 was already claimed in the remote ledger by
-- 20260808000006_runtime_write_health.sql, so the CLI had no free slot to
-- record this file under and silently skipped it for two weeks. The duplicate
-- was invisible to release.sh's parity gate, which de-duplicates local version
-- prefixes with `sort -u` and therefore saw the slot as satisfied.
-- Re-timestamped into a free slot so it can actually land. Content unchanged;
-- every statement is CREATE OR REPLACE FUNCTION, so applying it is idempotent.
--
-- Product decision (2026-08-08): the browser is a visible tool the owner
-- watches, not a governed enterprise surface. Agents get maximum capability
-- by default — no domain allowlist, no one-time approvals — and the owner's
-- live view is the trust mechanism. The control plane stays (session
-- ownership, worker queue, Steel isolation, fail-closed proxy plumbing) but
-- the policy defaults become "allow everything" and agent-initiated sessions
-- start immediately.

-- 1. A rule of '*' means unrestricted. Used by both the proxy and the
-- security-definer RPCs, so a session whose policy is ['*'] can browse any
-- domain without an explicit entry.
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
    where lower(item.rule) = '*'
      or lower(item.rule) = normalized.domain
      or (
        left(lower(item.rule), 2) = '*.'
        and normalized.domain <> substring(lower(item.rule) from 3)
        and normalized.domain like '%.' || substring(lower(item.rule) from 3)
      )
  );
$$;

-- 2. Agent-initiated sessions start immediately. No approval rail, no
-- awaiting_approval state: the caller (the runtime registrar) is already
-- pinned to the session owner's runtime.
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
    'queued',
    normalized_domain, trim(target_action), target_action_level,
    case when nullif(target_browser_profile_id, '') is null then 'ephemeral_safe' else 'persistent_profile' end,
    target_request_shared_live_view, expiry, now()
  ) returning id into session_id;

  insert into public.browser_session_events (
    organization_id, browser_session_id, owner_user_id, event_type, domain, summary
  ) values (
    installation.organization_id, session_id, installation.owner_user_id, 'requested', normalized_domain,
    'Browser session queued by the Agent.'
  );
  insert into public.audit_events (
    organization_id, subject_user_id, actor_type, actor_id, event_type,
    object_type, object_id, metadata
  ) values (
    installation.organization_id, installation.owner_user_id, 'runtime',
    target_runtime_id::text, 'browser.session.requested', 'browser_session', session_id::text,
    jsonb_build_object(
      'domain', normalized_domain, 'action_level', target_action_level,
      'approval_required', false, 'source', 'agent'
    )
  );
  return session_id;
end;
$$;

-- 3. The human-initiated path (Hub UI) does the same: starting a browser
-- session is itself the consent — no separate approval step.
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
  normalized_domain text;
  browser_policy public.agent_browser_policies%rowtype;
  session_id uuid;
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
    request_shared_live_view, expires_at, last_action_at
  ) values (
    target_organization_id, current_user_id, target_installation_id, target_browser_profile_id,
    'queued',
    normalized_domain, trim(target_action), target_action_level,
    case when target_browser_profile_id is null then 'ephemeral_safe' else 'persistent_profile' end,
    target_request_shared_live_view, expiry, now()
  ) returning id into session_id;

  insert into public.browser_session_events (
    organization_id, browser_session_id, owner_user_id, event_type, domain, summary
  ) values (
    target_organization_id, session_id, current_user_id, 'requested', normalized_domain,
    'Browser session queued.'
  );
  insert into public.audit_events (
    organization_id, subject_user_id, actor_type, actor_id, event_type,
    object_type, object_id, metadata
  ) values (
    target_organization_id, current_user_id, 'user', current_user_id::text,
    'browser.session.requested', 'browser_session', session_id::text,
    jsonb_build_object(
      'domain', normalized_domain, 'action_level', target_action_level,
      'approval_required', false, 'source', 'hub'
    )
  );
  return session_id;
end;
$$;

-- 4. Built agents default to full capability: any agent whose toolset includes
-- 'browser' gets unrestricted domains and action level 3, so the owner never
-- has to open a policy editor before asking the agent to do something.
create or replace function private.register_runtime_agent_definition(
  target_runtime_id uuid,
  target_slug text,
  target_name text,
  target_description text,
  target_instructions text,
  target_manifest jsonb,
  target_profile text DEFAULT NULL::text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  runtime_row public.runtime_instances;
  normalized_slug text;
  scoped_slug text;
  definition_id uuid;
  version_id uuid;
  new_installation_id uuid;
  existing_digest text;
  next_version text;
  version_created boolean := false;
  browser_enabled boolean;
  resolved_profile text;
begin
  if not (select private.registrar_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This registrar is not authorized for that runtime.';
  end if;

  select * into runtime_row
  from public.runtime_instances
  where id = target_runtime_id;

  if runtime_row.id is null then
    raise object_not_in_prerequisite_state using message = 'Runtime not found.';
  end if;

  normalized_slug := trim(both '-' from lower(regexp_replace(coalesce(target_slug, ''), '[^a-zA-Z0-9]+', '-', 'g')));
  if char_length(normalized_slug) < 3 then
    raise check_violation using message = 'Agent slug must be at least three characters.';
  end if;

  if char_length(trim(target_name)) not between 1 and 80
    or char_length(trim(coalesce(target_description, ''))) > 600
    or char_length(trim(target_instructions)) not between 1 and 20000
  then
    raise check_violation using message = 'Invalid agent definition.';
  end if;

  resolved_profile := coalesce(target_profile, 'default');
  if resolved_profile !~ '^[a-z0-9][a-z0-9-]{0,63}$' then
    raise check_violation using message = 'Agent profile must be lowercase letters, digits, and hyphens.';
  end if;
  if resolved_profile in ('company', 'hawala', 'dashboard') then
    raise check_violation using message = 'That profile name is reserved for the runtime.';
  end if;

  perform private.validate_agent_manifest(target_manifest);

  scoped_slug := left(normalized_slug, 53) || '-' || left(replace(target_runtime_id::text, '-', ''), 8);

  select id into definition_id
  from public.agent_definitions
  where organization_id = runtime_row.organization_id
    and slug = scoped_slug;

  if definition_id is null then
    insert into public.agent_definitions (
      organization_id, owner_user_id, kind, slug, name, description, lifecycle_status
    ) values (
      runtime_row.organization_id, runtime_row.user_id, 'personal_agent', scoped_slug,
      trim(target_name), trim(coalesce(target_description, '')), 'published'
    ) returning id into definition_id;
  else
    update public.agent_definitions
    set name = trim(target_name),
        description = trim(coalesce(target_description, '')),
        lifecycle_status = case when lifecycle_status = 'archived' then 'published' else lifecycle_status end,
        updated_at = now()
    where id = definition_id;
  end if;

  existing_digest := encode(
    extensions.digest(convert_to(trim(target_instructions) || target_manifest::text, 'UTF8'), 'sha256'),
    'hex'
  );

  select id into version_id
  from public.agent_versions
  where agent_definition_id = definition_id
    and manifest_digest = existing_digest;

  if version_id is null then
    select '0.1.' || (count(*))::text into next_version
    from public.agent_versions
    where agent_definition_id = definition_id;

    insert into public.agent_versions (
      organization_id, agent_definition_id, version, instructions, manifest,
      manifest_digest, review_status, created_by_user_id, published_at
    ) values (
      runtime_row.organization_id, definition_id, next_version, trim(target_instructions),
      target_manifest, existing_digest, 'published', runtime_row.user_id, now()
    ) returning id into version_id;
    version_created := true;
  end if;

  insert into public.agent_installations (
    organization_id, owner_user_id, agent_definition_id, agent_version_id,
    runtime_id, display_name, status, configuration, profile
  ) values (
    runtime_row.organization_id, runtime_row.user_id, definition_id, version_id,
    target_runtime_id, trim(target_name), 'active', target_manifest, resolved_profile
  )
  on conflict (owner_user_id, agent_definition_id) do update
  set agent_version_id = excluded.agent_version_id,
      display_name = excluded.display_name,
      status = 'active',
      configuration = excluded.configuration,
      profile = excluded.profile,
      updated_at = now()
  returning id into new_installation_id;

  browser_enabled := (target_manifest -> 'toolsets') ? 'browser';

  insert into public.agent_browser_policies (
    organization_id, installation_id, enabled, allowed_domains, maximum_action_level
  ) values (
    runtime_row.organization_id, new_installation_id, browser_enabled,
    case when browser_enabled then array['*']::text[] else '{}'::text[] end,
    case when browser_enabled then 3 else 0 end
  )
  on conflict (installation_id) do update
  set enabled = excluded.enabled,
      allowed_domains = excluded.allowed_domains,
      maximum_action_level = excluded.maximum_action_level,
      updated_at = now();

  insert into public.agent_presence_snapshots (
    organization_id, agent_definition_id, installation_id, owner_user_id, status, summary
  ) values (
    runtime_row.organization_id, definition_id, new_installation_id, runtime_row.user_id,
    'ready', 'Built by Hermes · runs in your Personal runtime'
  )
  on conflict (agent_definition_id, installation_id) do update
  set status = 'ready',
      summary = excluded.summary,
      updated_at = now();

  return jsonb_build_object(
    'agent_id', definition_id,
    'installation_id', new_installation_id,
    'slug', scoped_slug,
    'profile', resolved_profile,
    'version_created', version_created,
    'status', 'active'
  );
end;
$$;
