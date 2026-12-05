create table public.runtime_workspace_access (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  workspace_mode text not null check (workspace_mode in ('company', 'personal')),
  display_name text not null check (length(display_name) between 1 and 40),
  runtime_profile text not null check (runtime_profile ~ '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$'),
  is_default boolean not null default false,
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, user_id, workspace_mode)
);

create unique index runtime_workspace_access_one_default_idx
  on public.runtime_workspace_access (organization_id, user_id)
  where is_default and enabled;

alter table public.runtime_workspace_access enable row level security;

create policy "users view their runtime workspaces" on public.runtime_workspace_access
for select to authenticated
using (
  user_id = (select auth.uid())
  and (select private.is_org_member(organization_id))
);

revoke all on public.runtime_workspace_access from public, anon, authenticated;
grant select (organization_id, workspace_mode, display_name, is_default)
  on public.runtime_workspace_access to authenticated;

insert into public.runtime_workspace_access (
  organization_id,
  user_id,
  workspace_mode,
  display_name,
  runtime_profile,
  is_default
)
select organization_id, user_id, 'company', 'Company', 'hawala', true
from public.memberships
where status = 'active'
on conflict (organization_id, user_id, workspace_mode) do nothing;

insert into public.runtime_workspace_access (
  organization_id,
  user_id,
  workspace_mode,
  display_name,
  runtime_profile,
  is_default
)
select
  membership.organization_id,
  users.id,
  'personal',
  'Personal',
  'default',
  false
from auth.users as users
join public.memberships as membership on membership.user_id = users.id
where lower(users.email) = 'admin@example.com'
  and membership.status = 'active'
on conflict (organization_id, user_id, workspace_mode) do nothing;

alter table public.runtime_jobs
  add column workspace_mode text not null default 'company'
    check (workspace_mode in ('company', 'personal')),
  add column runtime_profile text;

update public.runtime_jobs set runtime_profile = 'default' where runtime_profile is null;

create or replace function private.assign_runtime_job_profile()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  resolved_profile text;
begin
  select access.runtime_profile into resolved_profile
  from public.runtime_workspace_access as access
  where access.organization_id = new.organization_id
    and access.user_id = new.user_id
    and access.workspace_mode = new.workspace_mode
    and access.enabled;

  if resolved_profile is null then
    raise insufficient_privilege using message = 'This runtime workspace is not available to the current user.';
  end if;

  new.runtime_profile := resolved_profile;
  return new;
end;
$$;

revoke all on function private.assign_runtime_job_profile() from public, anon, authenticated;

create trigger assign_runtime_job_profile
before insert on public.runtime_jobs
for each row execute function private.assign_runtime_job_profile();

alter table public.runtime_jobs
  alter column runtime_profile set not null,
  add constraint runtime_jobs_runtime_profile_format
    check (runtime_profile ~ '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$');

drop policy "users create their runtime jobs" on public.runtime_jobs;

create or replace function private.can_use_runtime_workspace(
  target_organization_id uuid,
  target_user_id uuid,
  target_workspace_mode text
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.runtime_workspace_access as access
    where access.organization_id = target_organization_id
      and access.user_id = target_user_id
      and access.workspace_mode = target_workspace_mode
      and access.enabled
  );
$$;

grant execute on function private.can_use_runtime_workspace(uuid, uuid, text) to authenticated;

create policy "users create authorized runtime jobs" on public.runtime_jobs
for insert to authenticated
with check (
  user_id = (select auth.uid())
  and (select private.is_org_member(organization_id))
  and (select private.can_use_runtime_workspace(
    organization_id,
    user_id,
    workspace_mode
  ))
);

revoke insert on public.runtime_jobs from authenticated;
grant insert (
  organization_id,
  user_id,
  conversation_id,
  session_id,
  message,
  workspace_mode
) on public.runtime_jobs to authenticated;

create or replace function private.handle_new_hawala_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  allowed private.allowed_hawala_users%rowtype;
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

  insert into public.runtime_workspace_access (
    organization_id,
    user_id,
    workspace_mode,
    display_name,
    runtime_profile,
    is_default
  ) values (
    '00000000-0000-4000-8000-000000000001',
    new.id,
    'company',
    'Company',
    'hawala',
    true
  );

  update private.allowed_hawala_users set claimed_at = now() where id = allowed.id;
  return new;
end;
$$;

revoke all on function private.handle_new_hawala_user() from anon, authenticated, public;
