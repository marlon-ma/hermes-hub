-- Runtime agent registrar
--
-- Hermes builds a private Agent inside an employee's Personal runtime (a
-- SKILL.md written with skill_manage, plus an optional cron entry) and then
-- registers it back to the Hub so it is visible, shareable, and governable.
--
-- The runtime container itself is credential-free by design
-- (infra/runtime/compose.personal.yaml is read_only with cap_drop: ALL), so the
-- registration call is made by a sidecar that holds the only credential. That
-- sidecar authenticates as an ordinary Supabase user — a "registrar" — and is
-- pinned by its own environment to exactly one runtime.
--
-- public.create_personal_agent_definition cannot serve this path: it derives
-- the target runtime from auth.uid(), and a registrar is never the agent's
-- owner. The functions below take the runtime explicitly and authorise the
-- caller against the registrar allowlist instead.
--
-- Manifest contract (jsonb, validated by private.validate_agent_manifest):
--   {
--     "schema_version": 1,
--     "slug":           "fintech-digest",
--     "skill_path":     "/opt/data/skills/agents/fintech-digest/SKILL.md",
--     "toolsets":       ["web", "x_search", "cronjob"],
--     "cron":           {"expression": "0 9 * * *", "timezone": "Europe/Berlin"} | null,
--     "allowed_domains":["reddit.com", "x.com"],
--     "surfaces":       ["dashboard"]
--   }

-- Grants are provisioned out of band (service role, at runtime-provisioning
-- time) — there is deliberately no insert policy, so a registrar can never
-- widen its own scope.
create table public.runtime_agent_registrars (
  user_id uuid not null references auth.users(id) on delete cascade,
  runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  label text not null default '' check (char_length(label) <= 120),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  revoked_at timestamptz,
  primary key (user_id, runtime_id)
);

create index runtime_agent_registrars_runtime_idx
  on public.runtime_agent_registrars (runtime_id)
  where revoked_at is null;

-- ---------------------------------------------------------------------------
-- Authorisation
-- ---------------------------------------------------------------------------

create or replace function private.registrar_serves_runtime(target_runtime_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.runtime_agent_registrars as registrar
    join public.runtime_instances as runtime
      on runtime.id = registrar.runtime_id
    where registrar.user_id = (select auth.uid())
      and registrar.runtime_id = target_runtime_id
      and registrar.revoked_at is null
      and runtime.workspace_mode = 'personal'
      and runtime.organization_id = registrar.organization_id
  );
$$;

grant execute on function private.registrar_serves_runtime(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Manifest validation
-- ---------------------------------------------------------------------------

create or replace function private.validate_agent_manifest(target_manifest jsonb)
returns void
language plpgsql
immutable
set search_path = ''
as $$
declare
  cron_entry jsonb;
begin
  -- Every check below coalesces the type probe. jsonb_typeof(NULL) is NULL, so
  -- an unqualified `<> 'array'` on a missing key yields NULL, which plpgsql
  -- treats as false — a missing skill_path or toolsets list would sail through.
  if target_manifest is null or coalesce(jsonb_typeof(target_manifest), 'null') <> 'object' then
    raise check_violation using message = 'Agent manifest must be an object.';
  end if;
  if coalesce(jsonb_typeof(target_manifest -> 'schema_version'), 'null') <> 'number'
    or (target_manifest -> 'schema_version')::int <> 1
  then
    raise check_violation using message = 'Unsupported agent manifest schema.';
  end if;
  -- Uppercase is allowed in the tail because the file is conventionally SKILL.md.
  if coalesce(target_manifest ->> 'skill_path', '') !~ '^/opt/data/skills/[a-z0-9][A-Za-z0-9._/-]{0,190}$'
    or coalesce(target_manifest ->> 'skill_path', '') like '%..%'
  then
    raise check_violation using message = 'Agent manifest skill_path is outside the runtime skills tree.';
  end if;
  if coalesce(jsonb_typeof(target_manifest -> 'toolsets'), 'null') <> 'array'
    or jsonb_array_length(target_manifest -> 'toolsets') > 30
    or exists (
      select 1
      from jsonb_array_elements(target_manifest -> 'toolsets') as toolset
      where jsonb_typeof(toolset) <> 'string'
        or toolset #>> '{}' !~ '^[a-z0-9][a-z0-9_-]{0,63}$'
    )
  then
    raise check_violation using message = 'Agent manifest toolsets are invalid.';
  end if;
  if target_manifest ? 'allowed_domains' then
    if coalesce(jsonb_typeof(target_manifest -> 'allowed_domains'), 'null') <> 'array'
      or jsonb_array_length(target_manifest -> 'allowed_domains') > 40
      or exists (
        select 1
        from jsonb_array_elements(target_manifest -> 'allowed_domains') as domain
        where jsonb_typeof(domain) <> 'string'
          or domain #>> '{}' !~ '^[a-z0-9*][a-z0-9.*-]{0,251}[a-z0-9]$'
      )
    then
      raise check_violation using message = 'Agent manifest allowed_domains are invalid.';
    end if;
  end if;
  cron_entry := target_manifest -> 'cron';
  if cron_entry is not null and jsonb_typeof(cron_entry) <> 'null' then
    if jsonb_typeof(cron_entry) <> 'object'
      or char_length(coalesce(cron_entry ->> 'expression', '')) not between 1 and 120
      or char_length(coalesce(cron_entry ->> 'timezone', '')) > 64
    then
      raise check_violation using message = 'Agent manifest cron entry is invalid.';
    end if;
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- Register (idempotent upsert of definition + version + installation)
-- ---------------------------------------------------------------------------

create or replace function private.register_runtime_agent_definition(
  target_runtime_id uuid,
  target_slug text,
  target_name text,
  target_description text,
  target_instructions text,
  target_manifest jsonb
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
  installation_id uuid;
  existing_digest text;
  next_version text;
  version_created boolean := false;
  browser_enabled boolean;
  manifest_domains text[];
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
    runtime_id, display_name, status, configuration
  ) values (
    runtime_row.organization_id, runtime_row.user_id, definition_id, version_id,
    target_runtime_id, trim(target_name), 'active', target_manifest
  )
  on conflict (owner_user_id, agent_definition_id) do update
  set agent_version_id = excluded.agent_version_id,
      display_name = excluded.display_name,
      status = 'active',
      configuration = excluded.configuration,
      updated_at = now()
  returning id into installation_id;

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
    runtime_row.organization_id, installation_id, browser_enabled,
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
    runtime_row.organization_id, definition_id, installation_id, runtime_row.user_id,
    'ready', 'Built by Hermes · runs in your Personal runtime'
  )
  on conflict (agent_definition_id, installation_id) do update
  set status = 'ready',
      summary = excluded.summary,
      updated_at = now();

  return jsonb_build_object(
    'agent_id', definition_id,
    'installation_id', installation_id,
    'slug', scoped_slug,
    'version_created', version_created,
    'status', 'active'
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- List / retire
-- ---------------------------------------------------------------------------

create or replace function private.list_runtime_agent_definitions(target_runtime_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  result jsonb;
begin
  if not (select private.registrar_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This registrar is not authorized for that runtime.';
  end if;

  select coalesce(jsonb_agg(entry order by entry ->> 'name'), '[]'::jsonb) into result
  from (
    select jsonb_build_object(
      'agent_id', definition.id,
      'slug', definition.slug,
      'name', definition.name,
      'description', definition.description,
      'status', installation.status,
      'lifecycle_status', definition.lifecycle_status,
      'manifest', installation.configuration,
      'updated_at', definition.updated_at
    ) as entry
    from public.agent_installations as installation
    join public.agent_definitions as definition
      on definition.id = installation.agent_definition_id
    where installation.runtime_id = target_runtime_id
  ) as entries;

  return result;
end;
$$;

create or replace function private.retire_runtime_agent_definition(
  target_runtime_id uuid,
  target_slug text,
  target_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  definition_id uuid;
begin
  if not (select private.registrar_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This registrar is not authorized for that runtime.';
  end if;
  if char_length(coalesce(target_reason, '')) > 500 then
    raise check_violation using message = 'Retirement reason is too long.';
  end if;

  select definition.id into definition_id
  from public.agent_installations as installation
  join public.agent_definitions as definition
    on definition.id = installation.agent_definition_id
  where installation.runtime_id = target_runtime_id
    and definition.slug = target_slug;

  if definition_id is null then
    raise object_not_in_prerequisite_state using message = 'No such agent on this runtime.';
  end if;

  update public.agent_definitions
  set lifecycle_status = 'archived', updated_at = now()
  where id = definition_id;

  update public.agent_installations
  set status = 'archived', updated_at = now()
  where runtime_id = target_runtime_id
    and agent_definition_id = definition_id;

  update public.agent_presence_snapshots
  set status = 'offline',
      summary = left(coalesce(nullif(trim(target_reason), ''), 'Retired by Hermes'), 500),
      updated_at = now()
  where agent_definition_id = definition_id;

  return jsonb_build_object('agent_id', definition_id, 'status', 'archived');
end;
$$;

-- ---------------------------------------------------------------------------
-- Public wrappers (security invoker — authorisation happens in private.*)
-- ---------------------------------------------------------------------------

create or replace function public.register_runtime_agent_definition(
  target_runtime_id uuid,
  target_slug text,
  target_name text,
  target_description text,
  target_instructions text,
  target_manifest jsonb
)
returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select private.register_runtime_agent_definition(
    target_runtime_id, target_slug, target_name, target_description,
    target_instructions, target_manifest
  );
$$;

create or replace function public.list_runtime_agent_definitions(target_runtime_id uuid)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select private.list_runtime_agent_definitions(target_runtime_id);
$$;

create or replace function public.retire_runtime_agent_definition(
  target_runtime_id uuid,
  target_slug text,
  target_reason text
)
returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select private.retire_runtime_agent_definition(target_runtime_id, target_slug, target_reason);
$$;

-- ---------------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------------

alter table public.runtime_agent_registrars enable row level security;

create policy "registrars view their own grants" on public.runtime_agent_registrars
for select to authenticated
using (
  user_id = (select auth.uid())
  or (select private.is_org_admin(organization_id))
);

grant select on public.runtime_agent_registrars to authenticated;

-- A security-invoker wrapper needs the caller to hold EXECUTE on the
-- security-definer function it calls, so the private grants mirror the
-- convention already used by create_personal_agent_definition.
revoke all on function private.registrar_serves_runtime(uuid) from public, anon;

revoke all on function private.register_runtime_agent_definition(uuid, text, text, text, text, jsonb) from public, anon;
grant execute on function private.register_runtime_agent_definition(uuid, text, text, text, text, jsonb) to authenticated;
revoke all on function public.register_runtime_agent_definition(uuid, text, text, text, text, jsonb) from public, anon;
grant execute on function public.register_runtime_agent_definition(uuid, text, text, text, text, jsonb) to authenticated;

revoke all on function private.list_runtime_agent_definitions(uuid) from public, anon;
grant execute on function private.list_runtime_agent_definitions(uuid) to authenticated;
revoke all on function public.list_runtime_agent_definitions(uuid) from public, anon;
grant execute on function public.list_runtime_agent_definitions(uuid) to authenticated;

revoke all on function private.retire_runtime_agent_definition(uuid, text, text) from public, anon;
grant execute on function private.retire_runtime_agent_definition(uuid, text, text) to authenticated;
revoke all on function public.retire_runtime_agent_definition(uuid, text, text) from public, anon;
grant execute on function public.retire_runtime_agent_definition(uuid, text, text) to authenticated;

-- Manifest validation is only ever reached from inside a definer function.
revoke all on function private.validate_agent_manifest(jsonb) from public, anon, authenticated;
