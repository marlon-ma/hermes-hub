-- Give each installed Agent a runtime profile.
--
-- Hermes now builds an Agent inside its own profile under the Personal runtime
-- (/opt/data/profiles/<slug>/), rather than sharing the runtime's skills tree.
-- The Hub records which profile an installation runs in so the two stay in sync
-- and so a profile is never quietly reused by a second agent.
--
-- 'default' is the pre-profiles world: an installation that never named a
-- profile keeps running out of the shared tree. Every other profile is unique
-- per runtime — two agents cannot claim the same non-default profile — so the
-- name maps one-to-one onto a directory the runtime actually owns.
--
-- The registrar gains an optional target_profile argument. Callers that predate
-- profiles (the current agent_registry_mcp.py sidecar omits it) resolve to
-- 'default' and behave exactly as before.

alter table public.agent_installations
  add column profile text not null default 'default'
    check (profile ~ '^[a-z0-9][a-z0-9-]{0,63}$');

comment on column public.agent_installations.profile is
  'The runtime profile this installation runs in (a directory under '
  '/opt/data/profiles/). ''default'' means the pre-profiles shared skills tree. '
  'Any other value is unique per runtime — see agent_installations_runtime_profile_idx.';

-- Two agents must not share a non-default profile on one runtime: the profile
-- names a real directory, and a collision would point both at the same files.
-- 'default' is exempt because legacy installations all share the runtime tree.
create unique index agent_installations_runtime_profile_idx
  on public.agent_installations (runtime_id, profile)
  where profile <> 'default';

-- The registrar function grows a seventh, optional argument. Because that
-- changes the signature, `create or replace` would leave the old six-argument
-- function in place as a second overload and make a six-argument call ambiguous.
-- Drop the six-argument versions first, then recreate at the new arity with a
-- default so old callers keep working unchanged.
drop function if exists public.register_runtime_agent_definition(uuid, text, text, text, text, jsonb);
drop function if exists private.register_runtime_agent_definition(uuid, text, text, text, text, jsonb);

create or replace function private.register_runtime_agent_definition(
  target_runtime_id uuid,
  target_slug text,
  target_name text,
  target_description text,
  target_instructions text,
  target_manifest jsonb,
  target_profile text default null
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
  manifest_domains text[];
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

  -- Mirror the column regex; omitting the argument keeps the legacy shared tree.
  resolved_profile := coalesce(target_profile, 'default');
  if resolved_profile !~ '^[a-z0-9][a-z0-9-]{0,63}$' then
    raise check_violation using message = 'Agent profile must be lowercase letters, digits, and hyphens.';
  end if;
  -- These names belong to the runtime, not an agent: 'company' plus the two
  -- profiles provision-pilot-runtimes.sh lays down (hawala, dashboard).
  if resolved_profile in ('company', 'hawala', 'dashboard') then
    raise check_violation using message = 'That profile name is reserved for the runtime.';
  end if;

  perform private.validate_agent_manifest(target_manifest);

  -- Deterministic per runtime: re-registering the same slug updates the same
  -- definition, while two employees in one organization cannot collide on
  -- agent_definitions.unique(organization_id, slug).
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

  -- Same instructions + same manifest is a no-op re-register: reuse the
  -- version rather than tripping unique (agent_definition_id, manifest_digest).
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
  manifest_domains := coalesce(
    (
      select array_agg(domain)
      from jsonb_array_elements_text(coalesce(target_manifest -> 'allowed_domains', '[]'::jsonb)) as domain
    ),
    '{}'
  );

  insert into public.agent_browser_policies (
    organization_id, installation_id, enabled, allowed_domains, maximum_action_level
  ) values (
    runtime_row.organization_id, new_installation_id, browser_enabled,
    case when browser_enabled then manifest_domains else '{}' end,
    -- Hermes-built agents start read-only; raising this stays a deliberate,
    -- owner-driven action from the Hub.
    0
  )
  on conflict (installation_id) do update
  set enabled = excluded.enabled,
      allowed_domains = excluded.allowed_domains,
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

create or replace function public.register_runtime_agent_definition(
  target_runtime_id uuid,
  target_slug text,
  target_name text,
  target_description text,
  target_instructions text,
  target_manifest jsonb,
  target_profile text default null
)
returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select private.register_runtime_agent_definition(
    target_runtime_id, target_slug, target_name, target_description,
    target_instructions, target_manifest, target_profile
  );
$$;

revoke all on function private.register_runtime_agent_definition(uuid, text, text, text, text, jsonb, text) from public, anon;
grant execute on function private.register_runtime_agent_definition(uuid, text, text, text, text, jsonb, text) to authenticated;
revoke all on function public.register_runtime_agent_definition(uuid, text, text, text, text, jsonb, text) from public, anon;
grant execute on function public.register_runtime_agent_definition(uuid, text, text, text, text, jsonb, text) to authenticated;
