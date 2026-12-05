-- Descriptions are presentation metadata. Editing one must not re-register an
-- agent, publish a version, resume its installation, or reset its browser policy.
alter table public.agent_definitions add column description_updated_at timestamptz;
comment on column public.agent_definitions.description_updated_at is
  'Last explicit description edit. Registrar refreshes preserve descriptions once this is set.';

create or replace function public.set_agent_description(
  target_definition_id uuid,
  target_description text
)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  saved_description text;
begin
  if target_description is null or char_length(trim(target_description)) > 600 then
    raise check_violation using message = 'Description must be text with at most 600 characters.';
  end if;
  if not private.can_manage_agent_definition(target_definition_id) or not exists (
    select 1 from public.agent_definitions as definition
    where definition.id = target_definition_id
      and private.is_org_member(definition.organization_id)
  ) then
    raise insufficient_privilege using message = 'Agent not found.';
  end if;

  update public.agent_definitions
  set description = trim(target_description), description_updated_at = now(), updated_at = now()
  where id = target_definition_id
  returning description into saved_description;

  return jsonb_build_object('agent_id', target_definition_id, 'description', saved_description);
end;
$$;

-- The registry sidecar authenticates as a registrar, not as the agent owner.
-- Resolve the exact installation on its fixed runtime before writing metadata.
create or replace function public.set_runtime_agent_description(
  target_runtime_id uuid,
  target_definition_id uuid,
  target_description text
)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  saved_description text;
begin
  if target_description is null or char_length(trim(target_description)) > 600 then
    raise check_violation using message = 'Description must be text with at most 600 characters.';
  end if;
  if not private.registrar_serves_runtime(target_runtime_id) or not exists (
    select 1 from public.agent_installations as installation
    join public.runtime_instances as runtime on runtime.id = installation.runtime_id
    join public.agent_definitions as definition on definition.id = installation.agent_definition_id
    where runtime.id = target_runtime_id
      and definition.id = target_definition_id
      and definition.organization_id = runtime.organization_id
      and definition.owner_user_id = runtime.user_id
      and installation.owner_user_id = runtime.user_id
      and (
        not private.is_job_hunt_agent_definition(definition.id)
        or private.job_hunt_runtime_allowed(runtime.id)
      )
  ) then
    raise insufficient_privilege using message = 'Agent not found on this runtime.';
  end if;

  update public.agent_definitions
  set description = trim(target_description), description_updated_at = now(), updated_at = now()
  where id = target_definition_id
  returning description into saved_description;

  return jsonb_build_object('agent_id', target_definition_id, 'description', saved_description);
end;
$$;

revoke all on function public.set_agent_description(uuid, text) from public, anon;
grant execute on function public.set_agent_description(uuid, text) to authenticated;
revoke all on function public.set_runtime_agent_description(uuid, uuid, text) from public, anon;
grant execute on function public.set_runtime_agent_description(uuid, uuid, text) to authenticated;

-- Keep the current registrar behavior and signature, but retain explicit
-- description edits when a provisioner re-registers its default definition.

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
        description = case when description_updated_at is null
          then trim(coalesce(target_description, '')) else description end,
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
