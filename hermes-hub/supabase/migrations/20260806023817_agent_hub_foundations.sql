create table public.agent_definitions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  owner_user_id uuid references auth.users(id) on delete cascade,
  kind text not null check (kind in ('personal_agent', 'company_template', 'company_service')),
  slug text not null check (slug ~ '^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$'),
  name text not null check (char_length(name) between 1 and 80),
  description text not null default '' check (char_length(description) <= 600),
  lifecycle_status text not null default 'draft'
    check (lifecycle_status in ('draft', 'published', 'deprecated', 'suspended', 'archived')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, slug),
  check (kind <> 'personal_agent' or owner_user_id is not null)
);

create table public.agent_versions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  agent_definition_id uuid not null references public.agent_definitions(id) on delete cascade,
  version text not null check (version ~ '^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-z0-9.-]+)?$'),
  instructions text not null check (char_length(instructions) between 1 and 20000),
  manifest jsonb not null default '{}'::jsonb check (jsonb_typeof(manifest) = 'object'),
  manifest_digest text not null check (manifest_digest ~ '^[a-f0-9]{64}$'),
  review_status text not null default 'draft'
    check (review_status in ('draft', 'in_review', 'published', 'rejected', 'deprecated')),
  created_by_user_id uuid references auth.users(id) on delete set null,
  published_by_user_id uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  published_at timestamptz,
  unique (agent_definition_id, version),
  unique (agent_definition_id, manifest_digest)
);

create table public.agent_installations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  owner_user_id uuid not null references auth.users(id) on delete cascade,
  agent_definition_id uuid not null references public.agent_definitions(id) on delete restrict,
  agent_version_id uuid not null references public.agent_versions(id) on delete restrict,
  runtime_id uuid not null references public.runtime_instances(id) on delete restrict,
  display_name text not null check (char_length(display_name) between 1 and 80),
  status text not null default 'draft'
    check (status in ('draft', 'active', 'paused', 'needs_auth', 'archived')),
  configuration jsonb not null default '{}'::jsonb check (jsonb_typeof(configuration) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (owner_user_id, agent_definition_id)
);

create table public.agent_share_grants (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  agent_definition_id uuid not null references public.agent_definitions(id) on delete cascade,
  granted_by_user_id uuid not null references auth.users(id) on delete cascade,
  grantee_type text not null check (grantee_type in ('user', 'organization')),
  grantee_label text not null check (char_length(grantee_label) between 1 and 320),
  grantee_user_id uuid references auth.users(id) on delete cascade,
  grantee_organization_id uuid references public.organizations(id) on delete cascade,
  role text not null check (role in ('viewer', 'runner', 'collaborator', 'manager')),
  office_visibility text not null default 'presence'
    check (office_visibility in ('presence', 'summary', 'activity', 'outputs')),
  expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  check (
    (grantee_type = 'user' and grantee_user_id is not null and grantee_organization_id is null)
    or
    (grantee_type = 'organization' and grantee_user_id is null and grantee_organization_id is not null)
  )
);

create unique index agent_share_grants_active_user_idx
  on public.agent_share_grants (agent_definition_id, grantee_user_id)
  where grantee_type = 'user' and revoked_at is null;

create unique index agent_share_grants_active_organization_idx
  on public.agent_share_grants (agent_definition_id, grantee_organization_id)
  where grantee_type = 'organization' and revoked_at is null;

create table public.agent_presence_snapshots (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  agent_definition_id uuid not null references public.agent_definitions(id) on delete cascade,
  installation_id uuid references public.agent_installations(id) on delete cascade,
  owner_user_id uuid references auth.users(id) on delete cascade,
  status text not null check (status in ('ready', 'working', 'waiting', 'needs_you', 'paused', 'offline')),
  summary text not null default '' check (char_length(summary) <= 500),
  activity_summary jsonb not null default '[]'::jsonb check (jsonb_typeof(activity_summary) = 'array'),
  updated_at timestamptz not null default now(),
  unique (agent_definition_id, installation_id)
);

create table public.agent_workspace_sessions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  agent_definition_id uuid not null references public.agent_definitions(id) on delete cascade,
  created_by_user_id uuid not null references auth.users(id) on delete cascade,
  title text not null check (char_length(title) between 1 and 160),
  visibility text not null default 'private'
    check (visibility in ('private', 'workspace', 'published_result')),
  source_conversation_id uuid,
  published_at timestamptz,
  created_at timestamptz not null default now()
);

create table public.agent_workspace_artifacts (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  agent_definition_id uuid not null references public.agent_definitions(id) on delete cascade,
  session_id uuid references public.agent_workspace_sessions(id) on delete set null,
  published_by_user_id uuid not null references auth.users(id) on delete cascade,
  title text not null check (char_length(title) between 1 and 160),
  artifact_type text not null check (artifact_type in ('document', 'file', 'table', 'image', 'link', 'summary')),
  storage_reference text not null,
  content_digest text not null check (content_digest ~ '^[a-f0-9]{64}$'),
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz not null default now()
);

create table public.browser_profiles (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  owner_user_id uuid references auth.users(id) on delete cascade,
  owner_type text not null check (owner_type in ('user', 'company_service')),
  trust_domain text not null check (trust_domain ~ '^[a-z0-9][a-z0-9._-]{1,126}[a-z0-9]$'),
  display_name text not null check (char_length(display_name) between 1 and 80),
  broker_reference text not null,
  status text not null default 'needs_auth' check (status in ('needs_auth', 'ready', 'revoked')),
  cookie_domains text[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, owner_user_id, trust_domain),
  check (
    (owner_type = 'user' and owner_user_id is not null)
    or (owner_type = 'company_service' and owner_user_id is null)
  )
);

create table public.agent_browser_policies (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  installation_id uuid not null unique references public.agent_installations(id) on delete cascade,
  enabled boolean not null default false,
  allowed_domains text[] not null default '{}',
  maximum_action_level smallint not null default 0 check (maximum_action_level between 0 and 3),
  require_live_view boolean not null default false,
  allow_shared_live_view boolean not null default false,
  max_steps integer not null default 40 check (max_steps between 1 and 500),
  max_duration_seconds integer not null default 900 check (max_duration_seconds between 30 and 14400),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.browser_sessions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  owner_user_id uuid references auth.users(id) on delete cascade,
  agent_run_id uuid references public.agent_runs(id) on delete cascade,
  installation_id uuid references public.agent_installations(id) on delete set null,
  browser_profile_id uuid references public.browser_profiles(id) on delete restrict,
  status text not null default 'queued'
    check (status in ('queued', 'starting', 'running', 'paused', 'takeover', 'completed', 'failed', 'cancelled')),
  current_domain text,
  live_view_reference text,
  recording_reference text,
  expires_at timestamptz not null,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now()
);

create index agent_definitions_owner_idx on public.agent_definitions (owner_user_id, updated_at desc);
create index agent_definitions_library_idx on public.agent_definitions (organization_id, kind, lifecycle_status, updated_at desc);
create index agent_versions_definition_idx on public.agent_versions (agent_definition_id, created_at desc);
create index agent_installations_owner_idx on public.agent_installations (owner_user_id, status, updated_at desc);
create index agent_presence_organization_idx on public.agent_presence_snapshots (organization_id, updated_at desc);
create index workspace_sessions_agent_idx on public.agent_workspace_sessions (agent_definition_id, created_at desc);
create index browser_sessions_owner_idx on public.browser_sessions (owner_user_id, created_at desc);

create or replace function private.can_manage_agent_definition(target_definition_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.agent_definitions as definition
    where definition.id = target_definition_id
      and (
        definition.owner_user_id = (select auth.uid())
        or (
          definition.kind in ('company_template', 'company_service')
          and (select private.is_org_admin(definition.organization_id))
        )
        or exists (
          select 1
          from public.agent_share_grants as share
          where share.agent_definition_id = definition.id
            and share.grantee_user_id = (select auth.uid())
            and share.role = 'manager'
            and share.revoked_at is null
            and (share.expires_at is null or share.expires_at > now())
        )
      )
  );
$$;

create or replace function private.can_view_agent_definition(target_definition_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.agent_definitions as definition
    where definition.id = target_definition_id
      and (
        definition.owner_user_id = (select auth.uid())
        or (
          definition.kind in ('company_template', 'company_service')
          and definition.lifecycle_status = 'published'
          and (select private.is_org_member(definition.organization_id))
        )
        or exists (
          select 1
          from public.agent_share_grants as share
          where share.agent_definition_id = definition.id
            and share.revoked_at is null
            and (share.expires_at is null or share.expires_at > now())
            and (
              share.grantee_user_id = (select auth.uid())
              or (
                share.grantee_organization_id = definition.organization_id
                and (select private.is_org_member(definition.organization_id))
              )
            )
        )
      )
  );
$$;

create or replace function private.can_run_agent_definition(target_definition_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.agent_definitions as definition
    where definition.id = target_definition_id
      and (
        definition.owner_user_id = (select auth.uid())
        or (
          definition.kind = 'company_service'
          and definition.lifecycle_status = 'published'
          and (select private.is_org_member(definition.organization_id))
        )
        or exists (
          select 1
          from public.agent_share_grants as share
          where share.agent_definition_id = definition.id
            and share.role in ('runner', 'collaborator', 'manager')
            and share.revoked_at is null
            and (share.expires_at is null or share.expires_at > now())
            and (
              share.grantee_user_id = (select auth.uid())
              or (
                share.grantee_organization_id = definition.organization_id
                and (select private.is_org_member(definition.organization_id))
              )
            )
        )
      )
  );
$$;

create or replace function private.create_personal_agent_definition(
  target_organization_id uuid,
  target_name text,
  target_description text,
  target_instructions text,
  target_browser_enabled boolean,
  target_allowed_domains text[],
  target_maximum_action_level smallint,
  target_allow_shared_live_view boolean
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := (select auth.uid());
  personal_runtime_id uuid;
  definition_id uuid;
  version_id uuid;
  installation_id uuid;
  normalized_slug text;
  version_manifest jsonb;
begin
  if current_user_id is null then
    raise insufficient_privilege using message = 'Authentication required.';
  end if;

  if not (select private.is_org_member(target_organization_id)) then
    raise insufficient_privilege using message = 'Active organization membership required.';
  end if;

  if char_length(trim(target_name)) not between 1 and 80
    or char_length(trim(target_description)) > 600
    or char_length(trim(target_instructions)) not between 1 and 20000
    or target_maximum_action_level not between 0 and 3
    or cardinality(coalesce(target_allowed_domains, '{}')) > 40
    or exists (
      select 1 from unnest(coalesce(target_allowed_domains, '{}')) as domain
      where domain !~ '^[a-z0-9*][a-z0-9.*-]{0,251}[a-z0-9]$'
    )
  then
    raise check_violation using message = 'Invalid agent definition.';
  end if;

  select runtime.id into personal_runtime_id
  from public.runtime_instances as runtime
  where runtime.organization_id = target_organization_id
    and runtime.user_id = current_user_id
    and runtime.workspace_mode = 'personal'
    and runtime.status = 'ready'
  order by runtime.created_at desc
  limit 1;

  if personal_runtime_id is null then
    raise object_not_in_prerequisite_state using message = 'Create My Saad before creating child agents.';
  end if;

  normalized_slug := trim(both '-' from lower(regexp_replace(trim(target_name), '[^a-zA-Z0-9]+', '-', 'g')));
  if char_length(normalized_slug) < 3 then
    normalized_slug := 'agent';
  end if;
  normalized_slug := left(normalized_slug, 54) || '-' || left(replace(gen_random_uuid()::text, '-', ''), 8);

  version_manifest := jsonb_build_object(
    'tools', '[]'::jsonb,
    'knowledge', jsonb_build_array('company_policy'),
    'browser', jsonb_build_object(
      'enabled', target_browser_enabled,
      'allowed_domains', to_jsonb(coalesce(target_allowed_domains, '{}')),
      'maximum_action_level', target_maximum_action_level,
      'allow_shared_live_view', target_allow_shared_live_view
    ),
    'approval_policy', case when target_maximum_action_level >= 2 then 'exact_action' else 'policy_based' end
  );

  insert into public.agent_definitions (
    organization_id, owner_user_id, kind, slug, name, description, lifecycle_status
  ) values (
    target_organization_id, current_user_id, 'personal_agent', normalized_slug,
    trim(target_name), trim(target_description), 'draft'
  ) returning id into definition_id;

  insert into public.agent_versions (
    organization_id, agent_definition_id, version, instructions, manifest,
    manifest_digest, review_status, created_by_user_id
  ) values (
    target_organization_id, definition_id, '0.1.0', trim(target_instructions), version_manifest,
    encode(extensions.digest(convert_to(trim(target_instructions) || version_manifest::text, 'UTF8'), 'sha256'), 'hex'),
    'draft', current_user_id
  ) returning id into version_id;

  insert into public.agent_installations (
    organization_id, owner_user_id, agent_definition_id, agent_version_id,
    runtime_id, display_name, status
  ) values (
    target_organization_id, current_user_id, definition_id, version_id,
    personal_runtime_id, trim(target_name), 'draft'
  ) returning id into installation_id;

  insert into public.agent_browser_policies (
    organization_id, installation_id, enabled, allowed_domains,
    maximum_action_level, allow_shared_live_view
  ) values (
    target_organization_id, installation_id, target_browser_enabled,
    coalesce(target_allowed_domains, '{}'), target_maximum_action_level,
    target_allow_shared_live_view
  );

  return definition_id;
end;
$$;

create or replace function public.create_personal_agent_definition(
  target_organization_id uuid,
  target_name text,
  target_description text,
  target_instructions text,
  target_browser_enabled boolean,
  target_allowed_domains text[],
  target_maximum_action_level smallint,
  target_allow_shared_live_view boolean
)
returns uuid
language sql
security invoker
set search_path = ''
as $$
  select private.create_personal_agent_definition(
    target_organization_id,
    target_name,
    target_description,
    target_instructions,
    target_browser_enabled,
    target_allowed_domains,
    target_maximum_action_level,
    target_allow_shared_live_view
  );
$$;

create or replace function private.share_agent_definition(
  target_definition_id uuid,
  target_email text,
  target_share_all boolean,
  target_role text,
  target_office_visibility text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := (select auth.uid());
  definition_organization_id uuid;
  recipient_user_id uuid;
  grant_id uuid;
begin
  if current_user_id is null or not (select private.can_manage_agent_definition(target_definition_id)) then
    raise insufficient_privilege using message = 'You cannot manage sharing for this Agent.';
  end if;
  if target_role not in ('viewer', 'runner', 'collaborator', 'manager')
    or target_office_visibility not in ('presence', 'summary', 'activity', 'outputs') then
    raise check_violation using message = 'Choose a valid role and visibility level.';
  end if;

  select definition.organization_id into definition_organization_id
  from public.agent_definitions as definition
  where definition.id = target_definition_id;

  if target_share_all then
    update public.agent_share_grants
    set role = target_role, office_visibility = target_office_visibility, revoked_at = null
    where agent_definition_id = target_definition_id
      and grantee_type = 'organization'
      and grantee_organization_id = definition_organization_id
      and revoked_at is null
    returning id into grant_id;
    if grant_id is null then
      insert into public.agent_share_grants (
        organization_id, agent_definition_id, granted_by_user_id, grantee_type,
        grantee_label, grantee_organization_id, role, office_visibility
      ) values (
        definition_organization_id, target_definition_id, current_user_id, 'organization',
        'Everyone at Hawala', definition_organization_id, target_role, target_office_visibility
      ) returning id into grant_id;
    end if;
    return grant_id;
  end if;

  select member.user_id into recipient_user_id
  from public.memberships as member
  join auth.users as account on account.id = member.user_id
  where member.organization_id = definition_organization_id
    and member.status = 'active'
    and lower(account.email) = lower(trim(target_email))
  limit 1;
  if recipient_user_id is null then
    raise invalid_parameter_value using message = 'No active Hawala employee matches that email.';
  end if;

  update public.agent_share_grants
  set role = target_role, office_visibility = target_office_visibility, grantee_label = lower(trim(target_email)), revoked_at = null
  where agent_definition_id = target_definition_id
    and grantee_type = 'user'
    and grantee_user_id = recipient_user_id
    and revoked_at is null
  returning id into grant_id;
  if grant_id is null then
    insert into public.agent_share_grants (
      organization_id, agent_definition_id, granted_by_user_id, grantee_type,
      grantee_label, grantee_user_id, role, office_visibility
    ) values (
      definition_organization_id, target_definition_id, current_user_id, 'user',
      lower(trim(target_email)), recipient_user_id, target_role, target_office_visibility
    ) returning id into grant_id;
  end if;
  return grant_id;
end;
$$;

create or replace function public.share_agent_definition(
  target_definition_id uuid,
  target_email text,
  target_share_all boolean,
  target_role text,
  target_office_visibility text
)
returns uuid
language sql
security invoker
set search_path = ''
as $$
  select private.share_agent_definition(
    target_definition_id, target_email, target_share_all, target_role, target_office_visibility
  );
$$;

revoke all on function private.can_manage_agent_definition(uuid) from public, anon;
revoke all on function private.can_view_agent_definition(uuid) from public, anon;
revoke all on function private.can_run_agent_definition(uuid) from public, anon;
grant execute on function private.can_manage_agent_definition(uuid) to authenticated;
grant execute on function private.can_view_agent_definition(uuid) to authenticated;
grant execute on function private.can_run_agent_definition(uuid) to authenticated;
revoke all on function private.create_personal_agent_definition(uuid, text, text, text, boolean, text[], smallint, boolean) from public, anon;
grant execute on function private.create_personal_agent_definition(uuid, text, text, text, boolean, text[], smallint, boolean) to authenticated;
revoke all on function public.create_personal_agent_definition(uuid, text, text, text, boolean, text[], smallint, boolean) from public, anon;
grant execute on function public.create_personal_agent_definition(uuid, text, text, text, boolean, text[], smallint, boolean) to authenticated;
revoke all on function private.share_agent_definition(uuid, text, boolean, text, text) from public, anon;
grant execute on function private.share_agent_definition(uuid, text, boolean, text, text) to authenticated;
revoke all on function public.share_agent_definition(uuid, text, boolean, text, text) from public, anon;
grant execute on function public.share_agent_definition(uuid, text, boolean, text, text) to authenticated;

alter table public.agent_definitions enable row level security;
alter table public.agent_versions enable row level security;
alter table public.agent_installations enable row level security;
alter table public.agent_share_grants enable row level security;
alter table public.agent_presence_snapshots enable row level security;
alter table public.agent_workspace_sessions enable row level security;
alter table public.agent_workspace_artifacts enable row level security;
alter table public.browser_profiles enable row level security;
alter table public.agent_browser_policies enable row level security;
alter table public.browser_sessions enable row level security;

create policy "members view authorized agent definitions"
on public.agent_definitions for select to authenticated
using ((select private.can_view_agent_definition(id)));

create policy "employees create private agent definitions"
on public.agent_definitions for insert to authenticated
with check (
  owner_user_id = (select auth.uid())
  and kind = 'personal_agent'
  and (select private.is_org_member(organization_id))
);

create policy "owners update private agent definitions"
on public.agent_definitions for update to authenticated
using ((select private.can_manage_agent_definition(id)))
with check ((select private.can_manage_agent_definition(id)));

create policy "owners archive private agent definitions"
on public.agent_definitions for delete to authenticated
using (owner_user_id = (select auth.uid()) and kind = 'personal_agent');

create policy "members view authorized agent versions"
on public.agent_versions for select to authenticated
using ((select private.can_view_agent_definition(agent_definition_id)));

create policy "owners create immutable agent versions"
on public.agent_versions for insert to authenticated
with check (
  created_by_user_id = (select auth.uid())
  and (select private.can_manage_agent_definition(agent_definition_id))
);

create policy "owners manage their installations"
on public.agent_installations for all to authenticated
using (owner_user_id = (select auth.uid()))
with check (
  owner_user_id = (select auth.uid())
  and (select private.can_view_agent_definition(agent_definition_id))
  and exists (
    select 1 from public.runtime_instances as runtime
    where runtime.id = agent_installations.runtime_id
      and runtime.organization_id = agent_installations.organization_id
      and runtime.user_id = (select auth.uid())
      and runtime.workspace_mode = 'personal'
  )
);

create policy "members view relevant agent shares"
on public.agent_share_grants for select to authenticated
using (
  granted_by_user_id = (select auth.uid())
  or grantee_user_id = (select auth.uid())
  or (
    grantee_organization_id = agent_share_grants.organization_id
    and (select private.is_org_member(agent_share_grants.organization_id))
  )
);

create policy "owners create agent shares"
on public.agent_share_grants for insert to authenticated
with check (
  granted_by_user_id = (select auth.uid())
  and (select private.can_manage_agent_definition(agent_definition_id))
  and (select private.is_org_member(organization_id))
  and (
    grantee_user_id is null
    or exists (
      select 1 from public.memberships as member
      where member.organization_id = agent_share_grants.organization_id
        and member.user_id = agent_share_grants.grantee_user_id
        and member.status = 'active'
    )
  )
);

create policy "owners revoke agent shares"
on public.agent_share_grants for update to authenticated
using (granted_by_user_id = (select auth.uid()))
with check (granted_by_user_id = (select auth.uid()));

create policy "members view shared agent presence"
on public.agent_presence_snapshots for select to authenticated
using ((select private.can_view_agent_definition(agent_definition_id)));

create policy "members view agent workspace sessions"
on public.agent_workspace_sessions for select to authenticated
using (
  created_by_user_id = (select auth.uid())
  or (
    visibility <> 'private'
    and (select private.can_view_agent_definition(agent_definition_id))
  )
);

create policy "members create scoped agent workspace sessions"
on public.agent_workspace_sessions for insert to authenticated
with check (
  created_by_user_id = (select auth.uid())
  and (select private.can_run_agent_definition(agent_definition_id))
  and (select private.is_org_member(organization_id))
);

create policy "members view published agent artifacts"
on public.agent_workspace_artifacts for select to authenticated
using ((select private.can_view_agent_definition(agent_definition_id)));

create policy "collaborators publish agent artifacts"
on public.agent_workspace_artifacts for insert to authenticated
with check (
  published_by_user_id = (select auth.uid())
  and (select private.can_run_agent_definition(agent_definition_id))
  and (select private.is_org_member(organization_id))
);

create policy "users manage their browser profiles"
on public.browser_profiles for all to authenticated
using (owner_type = 'user' and owner_user_id = (select auth.uid()))
with check (
  owner_type = 'user'
  and owner_user_id = (select auth.uid())
  and (select private.is_org_member(organization_id))
);

create policy "owners manage installed agent browser policy"
on public.agent_browser_policies for all to authenticated
using (exists (
  select 1 from public.agent_installations as installation
  where installation.id = agent_browser_policies.installation_id
    and installation.owner_user_id = (select auth.uid())
))
with check (exists (
  select 1 from public.agent_installations as installation
  where installation.id = agent_browser_policies.installation_id
    and installation.owner_user_id = (select auth.uid())
));

create policy "users view their browser sessions"
on public.browser_sessions for select to authenticated
using (owner_user_id = (select auth.uid()));

grant select, insert, update, delete on public.agent_definitions to authenticated;
grant select, insert on public.agent_versions to authenticated;
grant select, insert, update, delete on public.agent_installations to authenticated;
grant select, insert, update on public.agent_share_grants to authenticated;
grant select on public.agent_presence_snapshots to authenticated;
grant select, insert on public.agent_workspace_sessions to authenticated;
grant select, insert on public.agent_workspace_artifacts to authenticated;
grant select, insert, update, delete on public.browser_profiles to authenticated;
grant select, insert, update, delete on public.agent_browser_policies to authenticated;
grant select on public.browser_sessions to authenticated;

insert into public.agent_definitions (
  id, organization_id, owner_user_id, kind, slug, name, description, lifecycle_status
) values (
  '00000000-0000-4000-8000-000000000101',
  '00000000-0000-4000-8000-000000000001',
  null,
  'company_service',
  'customer-support',
  'Customer Support',
  'Triages customer questions, finds trusted answers, drafts replies, and escalates sensitive cases.',
  'published'
) on conflict (id) do nothing;

insert into public.agent_versions (
  id, organization_id, agent_definition_id, version, instructions, manifest,
  manifest_digest, review_status, published_at
) values (
  '00000000-0000-4000-8000-000000001101',
  '00000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000101',
  '1.0.0',
  'Triage authorized Intercom conversations. Read customer context, draft a response, and require human approval before any external action.',
  '{"tools":[{"provider":"intercom-readonly","actions":["search","read"]}],"approval_policy":"draft_only","knowledge":["company_policy","published_knowledge"],"browser":{"enabled":false}}'::jsonb,
  encode(extensions.digest(convert_to('customer-support:1.0.0:intercom-readonly:draft-only', 'UTF8'), 'sha256'), 'hex'),
  'published',
  now()
) on conflict (id) do nothing;

insert into public.agent_presence_snapshots (
  organization_id, agent_definition_id, installation_id, owner_user_id, status, summary
) values (
  '00000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000101',
  null,
  null,
  'ready',
  'Watching the authorized Intercom support inbox in read-only, draft-only mode.'
) on conflict (agent_definition_id, installation_id) do nothing;
