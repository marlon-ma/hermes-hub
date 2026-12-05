create table public.organization_capability_grants (
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  capability text not null check (capability = 'company_brain_operator'),
  granted_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (organization_id, user_id, capability)
);

create index organization_capability_grants_user_idx
  on public.organization_capability_grants (user_id);
create index organization_capability_grants_granted_by_idx
  on public.organization_capability_grants (granted_by)
  where granted_by is not null;

create or replace function private.can_manage_company_brain(target_organization_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.memberships as membership
    join public.organization_capability_grants as capability
      on capability.organization_id = membership.organization_id
      and capability.user_id = membership.user_id
      and capability.capability = 'company_brain_operator'
    where membership.organization_id = target_organization_id
      and membership.user_id = (select auth.uid())
      and membership.status = 'active'
  );
$$;

revoke all on function private.can_manage_company_brain(uuid) from public, anon;
grant execute on function private.can_manage_company_brain(uuid) to authenticated;

create or replace function private.seed_marlon_company_brain_operator()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if lower(new.email) = 'admin@example.com' then
    insert into public.organization_capability_grants (
      organization_id,
      user_id,
      capability
    ) values (
      '00000000-0000-4000-8000-000000000001',
      new.id,
      'company_brain_operator'
    ) on conflict do nothing;
  end if;
  return new;
end;
$$;

revoke all on function private.seed_marlon_company_brain_operator()
  from public, anon, authenticated;

create trigger seed_marlon_company_brain_operator
after insert on auth.users
for each row execute function private.seed_marlon_company_brain_operator();

insert into public.organization_capability_grants (
  organization_id,
  user_id,
  capability
)
select
  '00000000-0000-4000-8000-000000000001',
  users.id,
  'company_brain_operator'
from auth.users as users
where lower(users.email) = 'admin@example.com'
on conflict do nothing;

create table public.company_brain_config_revisions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  revision bigint not null check (revision > 0),
  schema_version integer not null default 1 check (schema_version > 0),
  config jsonb not null default '{}'::jsonb check (
    jsonb_typeof(config) = 'object'
    and octet_length(config::text) <= 65536
  ),
  status text not null default 'queued' check (
    status in ('queued', 'applying', 'applied', 'failed', 'superseded', 'rolled_back')
  ),
  change_summary text not null default '' check (length(change_summary) <= 240),
  error_code text check (error_code is null or error_code ~ '^[a-z0-9_]{1,80}$'),
  created_by uuid not null references auth.users(id) on delete restrict,
  applied_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, revision)
);

create index company_brain_config_revisions_status_idx
  on public.company_brain_config_revisions (organization_id, status, revision desc);
create index company_brain_config_revisions_created_by_idx
  on public.company_brain_config_revisions (created_by);

create table public.company_integrations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  provider text not null check (provider in ('github', 'notion', 'intercom', 'remote_mcp')),
  display_name text not null check (length(display_name) between 1 and 80),
  enabled boolean not null default false,
  access_mode text not null default 'read_only' check (access_mode in ('read_only', 'read_write')),
  scopes text[] not null default '{}',
  public_config jsonb not null default '{}'::jsonb check (
    jsonb_typeof(public_config) = 'object'
    and octet_length(public_config::text) <= 16384
  ),
  secret_reference text check (
    secret_reference is null
    or secret_reference ~ '^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,239}$'
  ),
  status text not null default 'needs_auth' check (
    status in ('connected', 'needs_auth', 'disabled', 'error')
  ),
  last_checked_at timestamptz,
  error_code text check (error_code is null or error_code ~ '^[a-z0-9_]{1,80}$'),
  updated_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, provider)
);

create index company_integrations_updated_by_idx
  on public.company_integrations (updated_by)
  where updated_by is not null;

create or replace function private.enforce_company_integration_update()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.id <> new.id
    or old.organization_id <> new.organization_id
    or old.provider <> new.provider
    or old.created_at <> new.created_at then
    raise insufficient_privilege using message = 'Company integration identity is immutable.';
  end if;

  if not (select private.can_manage_company_brain(old.organization_id))
    and (
      old.display_name is distinct from new.display_name
      or old.access_mode is distinct from new.access_mode
      or old.scopes is distinct from new.scopes
      or old.public_config is distinct from new.public_config
      or old.updated_by is distinct from new.updated_by
    ) then
    raise insufficient_privilege using message = 'Runtime Workers can only update connection health.';
  end if;

  new.updated_at := now();
  return new;
end;
$$;

revoke all on function private.enforce_company_integration_update()
  from public, anon, authenticated;

create trigger enforce_company_integration_update
before update on public.company_integrations
for each row execute function private.enforce_company_integration_update();

create table public.company_config_jobs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  revision_id uuid references public.company_brain_config_revisions(id) on delete cascade,
  operation text not null check (operation in ('apply', 'test', 'rollback')),
  request jsonb not null default '{}'::jsonb check (
    jsonb_typeof(request) = 'object'
    and octet_length(request::text) <= 65536
  ),
  result jsonb not null default '{}'::jsonb check (
    jsonb_typeof(result) = 'object'
    and octet_length(result::text) <= 16384
  ),
  status text not null default 'queued' check (
    status in ('queued', 'running', 'completed', 'failed', 'cancelled')
  ),
  claimed_by uuid references public.runtime_workers(user_id) on delete set null,
  claimed_at timestamptz,
  lease_expires_at timestamptz,
  completed_at timestamptz,
  error_code text check (error_code is null or error_code ~ '^[a-z0-9_]{1,80}$'),
  created_by uuid not null references auth.users(id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index company_config_jobs_worker_queue_idx
  on public.company_config_jobs (status, created_at)
  where status in ('queued', 'running');
create index company_config_jobs_organization_idx
  on public.company_config_jobs (organization_id);
create index company_config_jobs_runtime_idx
  on public.company_config_jobs (runtime_id);
create index company_config_jobs_revision_idx
  on public.company_config_jobs (revision_id)
  where revision_id is not null;
create index company_config_jobs_claimed_by_idx
  on public.company_config_jobs (claimed_by)
  where claimed_by is not null;
create index company_config_jobs_created_by_idx
  on public.company_config_jobs (created_by);

create or replace function private.enforce_company_config_job_transition()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.organization_id <> new.organization_id
    or old.runtime_id <> new.runtime_id
    or old.revision_id is distinct from new.revision_id
    or old.operation <> new.operation
    or old.request <> new.request
    or old.created_by <> new.created_by
    or old.created_at <> new.created_at then
    raise insufficient_privilege using message = 'Company configuration job identity is immutable.';
  end if;

  if not (
    (old.status = 'queued' and new.status in ('queued', 'running', 'cancelled'))
    or (old.status = 'running' and new.status in ('running', 'completed', 'failed'))
    or (old.status in ('completed', 'failed', 'cancelled') and new.status = old.status)
  ) then
    raise insufficient_privilege using message = 'Invalid company configuration job transition.';
  end if;
  return new;
end;
$$;

revoke all on function private.enforce_company_config_job_transition()
  from public, anon, authenticated;

create trigger enforce_company_config_job_transition
before update on public.company_config_jobs
for each row execute function private.enforce_company_config_job_transition();

alter table public.organization_capability_grants enable row level security;
alter table public.company_brain_config_revisions enable row level security;
alter table public.company_integrations enable row level security;
alter table public.company_config_jobs enable row level security;

create policy "users view their own organization capabilities"
on public.organization_capability_grants
for select to authenticated
using (
  user_id = (select auth.uid())
  and (select private.is_org_member(organization_id))
);

create policy "company operators view config revisions"
on public.company_brain_config_revisions
for select to authenticated
using ((select private.can_manage_company_brain(organization_id)));

create policy "company operators create config revisions"
on public.company_brain_config_revisions
for insert to authenticated
with check (
  created_by = (select auth.uid())
  and (select private.can_manage_company_brain(organization_id))
);

create policy "runtime workers view config revisions"
on public.company_brain_config_revisions
for select to authenticated
using ((select private.runtime_worker_serves_org(organization_id)));

create policy "runtime workers update config revision state"
on public.company_brain_config_revisions
for update to authenticated
using ((select private.runtime_worker_serves_org(organization_id)))
with check ((select private.runtime_worker_serves_org(organization_id)));

create policy "company operators manage integrations"
on public.company_integrations
for all to authenticated
using ((select private.can_manage_company_brain(organization_id)))
with check ((select private.can_manage_company_brain(organization_id)));

create policy "company operators view config jobs"
on public.company_config_jobs
for select to authenticated
using ((select private.can_manage_company_brain(organization_id)));

create policy "company operators create config jobs"
on public.company_config_jobs
for insert to authenticated
with check (
  created_by = (select auth.uid())
  and (select private.can_manage_company_brain(organization_id))
);

create policy "runtime workers view company config jobs"
on public.company_config_jobs
for select to authenticated
using ((select private.runtime_worker_serves_org(organization_id)));

create policy "runtime workers claim and complete company config jobs"
on public.company_config_jobs
for update to authenticated
using ((select private.runtime_worker_serves_org(organization_id)))
with check (
  (select private.runtime_worker_serves_org(organization_id))
  and claimed_by = (select auth.uid())
);

create policy "company operators append configuration audit events"
on public.audit_events
for insert to authenticated
with check (
  actor_type = 'user'
  and actor_id = (select auth.uid())::text
  and (select private.can_manage_company_brain(organization_id))
);

create or replace function public.propose_company_brain_config(
  target_organization_id uuid,
  target_config jsonb,
  target_change_summary text default ''
)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  next_revision bigint;
  revision_id uuid;
  shared_runtime_id uuid;
begin
  if not (select private.can_manage_company_brain(target_organization_id)) then
    raise insufficient_privilege using message = 'Company Brain operator access is required.';
  end if;
  if jsonb_typeof(target_config) <> 'object'
    or octet_length(target_config::text) > 65536 then
    raise check_violation using message = 'Company Brain configuration is invalid.';
  end if;
  if length(trim(target_change_summary)) > 240 then
    raise check_violation using message = 'Configuration summary is too long.';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(target_organization_id::text, 0));

  select shared.runtime_id into shared_runtime_id
  from public.organization_runtime_instances as shared
  where shared.organization_id = target_organization_id
    and shared.workspace_mode = 'company';
  if shared_runtime_id is null then
    raise object_not_in_prerequisite_state using message = 'Company Brain runtime is not ready.';
  end if;

  select coalesce(max(revision), 0) + 1 into next_revision
  from public.company_brain_config_revisions
  where organization_id = target_organization_id;

  insert into public.company_brain_config_revisions (
    organization_id,
    revision,
    config,
    status,
    change_summary,
    created_by
  ) values (
    target_organization_id,
    next_revision,
    target_config,
    'queued',
    trim(target_change_summary),
    (select auth.uid())
  ) returning id into revision_id;

  insert into public.company_config_jobs (
    organization_id,
    runtime_id,
    revision_id,
    operation,
    request,
    created_by
  ) values (
    target_organization_id,
    shared_runtime_id,
    revision_id,
    'apply',
    jsonb_build_object('schema_version', 1, 'config', target_config),
    (select auth.uid())
  );

  insert into public.audit_events (
    organization_id,
    subject_user_id,
    actor_type,
    actor_id,
    event_type,
    object_type,
    object_id,
    metadata
  ) values (
    target_organization_id,
    (select auth.uid()),
    'user',
    (select auth.uid())::text,
    'company_brain.config.proposed',
    'company_brain_config_revision',
    revision_id::text,
    jsonb_build_object('revision', next_revision)
  );

  return revision_id;
end;
$$;

revoke all on function public.propose_company_brain_config(uuid, jsonb, text)
  from public, anon;
grant execute on function public.propose_company_brain_config(uuid, jsonb, text)
  to authenticated;

revoke all on public.organization_capability_grants from public, anon, authenticated;
revoke all on public.company_brain_config_revisions from public, anon, authenticated;
revoke all on public.company_integrations from public, anon, authenticated;
revoke all on public.company_config_jobs from public, anon, authenticated;

grant select (organization_id, user_id, capability, created_at)
  on public.organization_capability_grants to authenticated;
grant select, insert on public.company_brain_config_revisions to authenticated;
grant update (status, error_code, applied_at, updated_at)
  on public.company_brain_config_revisions to authenticated;
grant select, insert, update on public.company_integrations to authenticated;
grant select, insert on public.company_config_jobs to authenticated;
grant update (
  status,
  claimed_by,
  claimed_at,
  lease_expires_at,
  completed_at,
  error_code,
  result,
  updated_at
) on public.company_config_jobs to authenticated;
grant insert on public.audit_events to authenticated;

insert into public.company_integrations (
  organization_id,
  provider,
  display_name,
  enabled,
  access_mode,
  scopes,
  public_config,
  secret_reference,
  status
)
values
  (
    '00000000-0000-4000-8000-000000000001',
    'intercom',
    'Intercom',
    true,
    'read_only',
    array['conversations:read'],
    '{"mcp_server":"intercom-readonly"}'::jsonb,
    'runtime-env:INTERCOM_ACCESS_TOKEN',
    'connected'
  ),
  (
    '00000000-0000-4000-8000-000000000001',
    'github',
    'GitHub',
    false,
    'read_only',
    '{}',
    '{}'::jsonb,
    null,
    'needs_auth'
  ),
  (
    '00000000-0000-4000-8000-000000000001',
    'notion',
    'Notion',
    false,
    'read_only',
    '{}',
    '{}'::jsonb,
    null,
    'needs_auth'
  )
on conflict (organization_id, provider) do nothing;
