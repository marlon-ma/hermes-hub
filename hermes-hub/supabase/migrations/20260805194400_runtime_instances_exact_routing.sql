create table public.runtime_instances (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  workspace_mode text not null check (workspace_mode in ('company', 'personal')),
  runtime_profile text not null check (runtime_profile ~ '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$'),
  status text not null default 'provisioning'
    check (status in ('provisioning', 'warming', 'ready', 'draining', 'stopped', 'unhealthy', 'deleting')),
  generation integer not null default 1 check (generation > 0),
  deployment_mode text not null default 'dedicated'
    check (deployment_mode in ('legacy_shared', 'dedicated')),
  host_ref text,
  container_ref text,
  volume_ref text,
  encryption_key_ref text,
  profile_release_id uuid,
  last_seen_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, user_id, workspace_mode)
);

create table public.runtime_worker_assignments (
  runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  worker_user_id uuid not null references auth.users(id) on delete cascade,
  status text not null default 'active' check (status in ('active', 'draining', 'disabled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (runtime_id, worker_user_id)
);

create index runtime_instances_owner_status_idx
  on public.runtime_instances (organization_id, user_id, workspace_mode, status);

create index runtime_worker_assignments_worker_idx
  on public.runtime_worker_assignments (worker_user_id, status, runtime_id);

alter table public.runtime_instances enable row level security;
alter table public.runtime_worker_assignments enable row level security;

create or replace function private.runtime_worker_serves_runtime(target_runtime_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.runtime_worker_assignments as assignment
    where assignment.worker_user_id = (select auth.uid())
      and assignment.runtime_id = target_runtime_id
      and assignment.status <> 'disabled'
  );
$$;

grant execute on function private.runtime_worker_serves_runtime(uuid) to authenticated;

create policy "users view their runtime instances" on public.runtime_instances
for select to authenticated
using (
  user_id = (select auth.uid())
  and (select private.is_org_member(organization_id))
);

create policy "workers view assigned runtime instances" on public.runtime_instances
for select to authenticated
using ((select private.runtime_worker_serves_runtime(id)));

create policy "workers view their runtime assignments" on public.runtime_worker_assignments
for select to authenticated
using (worker_user_id = (select auth.uid()));

revoke all on public.runtime_instances from public, anon, authenticated;
revoke all on public.runtime_worker_assignments from public, anon, authenticated;
grant select (id, organization_id, workspace_mode, status, generation, deployment_mode, last_seen_at)
  on public.runtime_instances to authenticated;
grant select (runtime_id, worker_user_id, status)
  on public.runtime_worker_assignments to authenticated;

insert into public.runtime_instances (
  organization_id,
  user_id,
  workspace_mode,
  runtime_profile,
  status,
  generation,
  deployment_mode,
  host_ref
)
select
  access.organization_id,
  access.user_id,
  access.workspace_mode,
  access.runtime_profile,
  'ready',
  1,
  'legacy_shared',
  'digitalocean-pilot-01'
from public.runtime_workspace_access as access
where access.enabled
on conflict (organization_id, user_id, workspace_mode) do nothing;

alter table public.runtime_workspace_access
  add column runtime_id uuid references public.runtime_instances(id) on delete restrict;

update public.runtime_workspace_access as access
set runtime_id = runtime.id
from public.runtime_instances as runtime
where runtime.organization_id = access.organization_id
  and runtime.user_id = access.user_id
  and runtime.workspace_mode = access.workspace_mode
  and access.runtime_id is null;

alter table public.runtime_workspace_access alter column runtime_id set not null;

insert into public.runtime_worker_assignments (runtime_id, worker_user_id)
select runtime.id, worker.user_id
from public.runtime_instances as runtime
join public.runtime_workers as worker
  on worker.organization_id = runtime.organization_id
where worker.status <> 'disabled'
on conflict (runtime_id, worker_user_id) do nothing;

alter table public.runtime_jobs
  add column runtime_id uuid references public.runtime_instances(id) on delete restrict;

update public.runtime_jobs as job
set runtime_id = access.runtime_id
from public.runtime_workspace_access as access
where access.organization_id = job.organization_id
  and access.user_id = job.user_id
  and access.workspace_mode = job.workspace_mode
  and job.runtime_id is null;

alter table public.runtime_jobs alter column runtime_id set not null;

create index runtime_jobs_runtime_queue_idx
  on public.runtime_jobs (runtime_id, status, created_at)
  where status in ('queued', 'running');

drop trigger assign_runtime_job_profile on public.runtime_jobs;
drop function private.assign_runtime_job_profile();

create or replace function private.assign_runtime_job_identity()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  resolved_profile text;
  resolved_runtime_id uuid;
begin
  select access.runtime_profile, access.runtime_id
    into resolved_profile, resolved_runtime_id
  from public.runtime_workspace_access as access
  join public.runtime_instances as runtime on runtime.id = access.runtime_id
  where access.organization_id = new.organization_id
    and access.user_id = new.user_id
    and access.workspace_mode = new.workspace_mode
    and access.enabled
    and runtime.status = 'ready';

  if resolved_profile is null or resolved_runtime_id is null then
    raise insufficient_privilege using message = 'This runtime workspace is not ready for the current user.';
  end if;

  new.runtime_profile := resolved_profile;
  new.runtime_id := resolved_runtime_id;
  return new;
end;
$$;

revoke all on function private.assign_runtime_job_identity() from public, anon, authenticated;

create trigger assign_runtime_job_identity
before insert on public.runtime_jobs
for each row execute function private.assign_runtime_job_identity();

drop policy "runtime workers view organization jobs" on public.runtime_jobs;
drop policy "runtime workers claim and complete jobs" on public.runtime_jobs;

create policy "runtime workers view assigned runtime jobs" on public.runtime_jobs
for select to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)));

create policy "runtime workers claim and complete assigned jobs" on public.runtime_jobs
for update to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)))
with check (
  (select private.runtime_worker_serves_runtime(runtime_id))
  and claimed_by = (select auth.uid())
);

create or replace function private.handle_new_hawala_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  allowed private.allowed_hawala_users%rowtype;
  company_runtime_id uuid;
begin
  select * into allowed
  from private.allowed_hawala_users
  where lower(email) = lower(new.email)
    and status = 'active'
    and (allowed_until is null or allowed_until > now())
  for update;

  if not found then
    raise exception 'User is not on the Hawala allowlist';
  end if;

  insert into public.memberships (organization_id, user_id, employee_id, role)
  values ('00000000-0000-4000-8000-000000000001', new.id, allowed.hawala_employee_id, allowed.role);

  insert into public.agent_profiles (organization_id, user_id)
  values ('00000000-0000-4000-8000-000000000001', new.id);

  insert into public.runtime_instances (
    organization_id,
    user_id,
    workspace_mode,
    runtime_profile,
    status,
    deployment_mode
  ) values (
    '00000000-0000-4000-8000-000000000001',
    new.id,
    'company',
    'hawala',
    'provisioning',
    'dedicated'
  ) returning id into company_runtime_id;

  insert into public.runtime_workspace_access (
    organization_id,
    user_id,
    workspace_mode,
    display_name,
    runtime_profile,
    runtime_id,
    is_default
  ) values (
    '00000000-0000-4000-8000-000000000001',
    new.id,
    'company',
    'Company',
    'hawala',
    company_runtime_id,
    true
  );

  update private.allowed_hawala_users set claimed_at = now() where id = allowed.id;
  return new;
end;
$$;

revoke all on function private.handle_new_hawala_user() from anon, authenticated, public;
