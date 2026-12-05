-- Job Hunt's ordinary Agent must obey the same rollout gate as /job-hunt.
-- The original provisioner registered it for every Personal runtime. Keep the
-- historical rows, but hide/disable installations whose owners are not allowed.

create or replace function private.is_job_hunt_agent_definition(target_definition_id uuid)
returns boolean language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.agent_definitions as definition
    where definition.id = target_definition_id
      and (
        definition.slug ~ '^job-hunt(-[0-9a-f]{8})?$'
        or exists (
          select 1 from public.agent_versions as version
          where version.agent_definition_id = definition.id
            and version.manifest ->> 'slug' = 'job-hunt'
        )
      )
  );
$$;

-- Use the caller's current Auth email, never an admin role or a share grant.
create or replace function private.job_hunt_agent_access_allowed(target_definition_id uuid)
returns boolean language sql stable security definer set search_path = ''
as $$
  select not private.is_job_hunt_agent_definition(target_definition_id)
    or (select private.job_hunt_enabled());
$$;

create or replace function private.job_hunt_runtime_allowed(target_runtime_id uuid)
returns boolean language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.runtime_instances as runtime
    join auth.users as owner on owner.id = runtime.user_id
    join public.job_hunt_allowlist as allowed on lower(allowed.email) = lower(owner.email)
    where runtime.id = target_runtime_id and runtime.workspace_mode = 'personal'
  );
$$;

-- The worker checks this before obtaining registrar standing or registering.
-- Unrelated callers receive false without learning the runtime owner's email.
create or replace function public.runtime_job_hunt_enabled(target_runtime_id uuid)
returns boolean language sql stable security definer set search_path = ''
as $$
  select private.job_hunt_runtime_allowed(target_runtime_id)
    and (
      (select private.runtime_worker_serves_runtime(target_runtime_id))
      or (select private.registrar_serves_runtime(target_runtime_id))
      or exists (
        select 1 from public.runtime_instances as runtime
        where runtime.id = target_runtime_id and runtime.user_id = (select auth.uid())
      )
    );
$$;

revoke all on function private.is_job_hunt_agent_definition(uuid) from public, anon, authenticated;
revoke all on function private.job_hunt_runtime_allowed(uuid) from public, anon, authenticated;
revoke all on function private.job_hunt_agent_access_allowed(uuid) from public, anon;
grant execute on function private.job_hunt_agent_access_allowed(uuid) to authenticated;
revoke all on function public.runtime_job_hunt_enabled(uuid) from public, anon;
grant execute on function public.runtime_job_hunt_enabled(uuid) to authenticated;

-- These shared helpers govern the directory, detail/share pages, sessions,
-- artifacts and their SECURITY DEFINER RPCs as well as ordinary PostgREST reads.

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
      and private.job_hunt_agent_access_allowed(definition.id)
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
      and private.job_hunt_agent_access_allowed(definition.id)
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
      and private.job_hunt_agent_access_allowed(definition.id)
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

create or replace function private.can_view_agent_tasks_for_assignee(
  target_organization_id uuid,
  target_runtime_id uuid,
  target_assignee text
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.agent_installations as installation
    join public.agent_definitions as definition
      on definition.id = installation.agent_definition_id
    join public.agent_share_grants as share
      on share.agent_definition_id = definition.id
    where definition.organization_id = target_organization_id
      and private.job_hunt_agent_access_allowed(definition.id)
      and installation.runtime_id = target_runtime_id
      and installation.profile is not null
      and lower(installation.profile) = lower(target_assignee)
      and share.revoked_at is null
      and (share.expires_at is null or share.expires_at > now())
      and share.scope in ('tasks', 'both')
      and (
        share.grantee_user_id = (select auth.uid())
        or (
          share.grantee_organization_id = definition.organization_id
          and (select private.is_org_member(definition.organization_id))
        )
      )
  );
$$;

-- The owner-only installation policy used to reveal Job Hunt even when the
-- definition was hidden. A restrictive policy also covers old/retired rows and
-- prevents existing owner policies from OR-ing their way around this gate.
create policy "job hunt installations require rollout access"
on public.agent_installations as restrictive for all to authenticated
using (private.job_hunt_agent_access_allowed(agent_definition_id))
with check (private.job_hunt_agent_access_allowed(agent_definition_id));

-- SECURITY DEFINER registration bypasses RLS. Enforce owner eligibility at the
-- write boundary, including registrar upserts and owner lifecycle reactivation.
create or replace function private.enforce_job_hunt_installation_allowlist()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if new.status <> 'archived' and (
    private.is_job_hunt_agent_definition(new.agent_definition_id)
    or new.configuration ->> 'slug' = 'job-hunt'
  ) then
    if not private.job_hunt_runtime_allowed(new.runtime_id) or not exists (
      select 1 from public.runtime_instances as runtime
      where runtime.id = new.runtime_id and runtime.user_id = new.owner_user_id
    ) then
      raise insufficient_privilege using message = 'Job Hunt is not enabled for this runtime owner.';
    end if;
  end if;
  return new;
end;
$$;
revoke all on function private.enforce_job_hunt_installation_allowlist() from public, anon, authenticated;
create trigger enforce_job_hunt_installation_allowlist
before insert or update on public.agent_installations
for each row execute function private.enforce_job_hunt_installation_allowlist();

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
    select inst.* into installation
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
  if private.is_job_hunt_agent_definition(installation.agent_definition_id)
    and (installation.status <> 'active' or not private.job_hunt_runtime_allowed(target_runtime_id))
  then
    raise insufficient_privilege using message = 'Job Hunt is not enabled for this runtime owner.';
  end if;
  return installation;
end;
$$;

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
      and (
        not private.is_job_hunt_agent_definition(definition.id)
        or private.job_hunt_runtime_allowed(target_runtime_id)
      )
  ) as entries;

  return result;
end;
$$;

-- Revoke the mistakenly installed instances without deleting conversation or
-- application history. The definition and installation gates also hide Retired.
update public.agent_installations as installation
set status = 'archived', updated_at = now()
where private.is_job_hunt_agent_definition(installation.agent_definition_id)
  and (not private.job_hunt_runtime_allowed(installation.runtime_id) or not exists (
    select 1 from public.runtime_instances as runtime
    where runtime.id = installation.runtime_id and runtime.user_id = installation.owner_user_id
  ));

update public.agent_browser_policies as policy
set enabled = false, updated_at = now()
from public.agent_installations as installation
where policy.installation_id = installation.id
  and private.is_job_hunt_agent_definition(installation.agent_definition_id)
  and installation.status = 'archived';

update public.agent_presence_snapshots as presence
set status = 'offline', summary = 'Job Hunt access is restricted.', updated_at = now()
from public.agent_installations as installation
where presence.installation_id = installation.id
  and private.is_job_hunt_agent_definition(installation.agent_definition_id)
  and installation.status = 'archived';

update public.agent_definitions as definition
set lifecycle_status = 'archived', updated_at = now()
where private.is_job_hunt_agent_definition(definition.id)
  and not exists (
    select 1 from auth.users as owner
    join public.job_hunt_allowlist as allowed on lower(allowed.email) = lower(owner.email)
    where owner.id = definition.owner_user_id
  );
