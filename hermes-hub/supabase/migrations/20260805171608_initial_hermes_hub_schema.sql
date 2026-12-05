create schema if not exists private;

create type public.app_role as enum ('employee', 'admin', 'security_admin');
create type public.agent_status as enum ('ready', 'working', 'paused', 'needs_setup');
create type public.connection_status as enum ('connected', 'needs_auth', 'revoked');
create type public.task_status as enum ('queued', 'running', 'waiting', 'completed', 'failed', 'cancelled');
create type public.approval_status as enum ('pending', 'approved', 'denied', 'expired');

create table private.allowed_hawala_users (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  hawala_employee_id text,
  display_name text,
  role public.app_role not null default 'employee',
  status text not null default 'active' check (status in ('active', 'disabled')),
  allowed_until timestamptz,
  claimed_at timestamptz,
  created_at timestamptz not null default now()
);

create unique index allowed_hawala_users_email_idx
  on private.allowed_hawala_users (lower(email));

create table public.organizations (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  name text not null,
  created_at timestamptz not null default now()
);

insert into public.organizations (id, slug, name)
values ('00000000-0000-4000-8000-000000000001', 'hawala', 'Hawala')
on conflict (slug) do nothing;

create table public.memberships (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  employee_id text,
  role public.app_role not null default 'employee',
  status text not null default 'active' check (status in ('active', 'suspended', 'offboarding')),
  created_at timestamptz not null default now(),
  unique (organization_id, user_id)
);

create table public.platform_identities (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  provider text not null,
  provider_tenant_id text not null,
  provider_user_id text not null,
  assurance_level text not null default 'linked',
  created_at timestamptz not null default now(),
  unique (provider, provider_tenant_id, provider_user_id)
);

create table public.agent_profiles (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null default 'Primary Saad',
  runtime_status public.agent_status not null default 'ready',
  profile_version text not null default 'v0',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, user_id)
);

create table public.agents (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  owner_user_id uuid not null references auth.users(id) on delete cascade,
  profile_id uuid not null references public.agent_profiles(id) on delete cascade,
  parent_agent_id uuid references public.agents(id) on delete restrict,
  name text not null,
  description text not null default '',
  status public.agent_status not null default 'ready',
  capabilities jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.agent_delegations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  owner_user_id uuid not null references auth.users(id) on delete cascade,
  parent_agent_id uuid not null references public.agents(id) on delete cascade,
  child_agent_id uuid not null references public.agents(id) on delete cascade,
  task_id uuid,
  allowed_tools text[] not null default '{}',
  denied_tools text[] not null default '{}',
  budget_cents integer not null default 0 check (budget_cents >= 0),
  max_tool_calls integer not null default 0 check (max_tool_calls >= 0),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  check (parent_agent_id <> child_agent_id)
);

create table public.model_connections (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  provider text not null,
  account_hint text,
  broker_reference text not null,
  default_model text,
  status public.connection_status not null default 'needs_auth',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, provider, broker_reference)
);

create table public.tool_connections (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  provider text not null,
  account_hint text,
  broker_reference text not null,
  scopes text[] not null default '{}',
  status public.connection_status not null default 'needs_auth',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, provider, broker_reference)
);

create table public.tasks (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  agent_id uuid references public.agents(id) on delete set null,
  title text not null,
  status public.task_status not null default 'queued',
  source_channel text not null default 'dashboard',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.agent_delegations
  add constraint agent_delegations_task_id_fkey
  foreign key (task_id) references public.tasks(id) on delete cascade;

create table public.agent_runs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  task_id uuid not null references public.tasks(id) on delete cascade,
  agent_id uuid references public.agents(id) on delete set null,
  status public.task_status not null default 'queued',
  model_provider text,
  cost_cents integer not null default 0 check (cost_cents >= 0),
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now()
);

create table public.approvals (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  task_id uuid references public.tasks(id) on delete cascade,
  agent_id uuid references public.agents(id) on delete set null,
  action text not null,
  payload_digest text not null,
  payload_summary jsonb not null default '{}'::jsonb,
  nonce uuid not null default gen_random_uuid(),
  status public.approval_status not null default 'pending',
  expires_at timestamptz not null,
  resolved_at timestamptz,
  created_at timestamptz not null default now(),
  unique (nonce)
);

create table public.audit_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  subject_user_id uuid references auth.users(id) on delete set null,
  actor_type text not null,
  actor_id text not null,
  event_type text not null,
  object_type text,
  object_id text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index memberships_user_id_idx on public.memberships(user_id);
create index agents_owner_user_id_idx on public.agents(owner_user_id);
create index tasks_user_id_status_idx on public.tasks(user_id, status);
create index approvals_user_id_status_idx on public.approvals(user_id, status);
create index audit_events_subject_created_idx on public.audit_events(subject_user_id, created_at desc);

create or replace function private.is_org_member(target_organization_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.memberships
    where organization_id = target_organization_id
      and user_id = (select auth.uid())
      and status = 'active'
  );
$$;

create or replace function private.is_org_admin(target_organization_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.memberships
    where organization_id = target_organization_id
      and user_id = (select auth.uid())
      and status = 'active'
      and role in ('admin', 'security_admin')
  );
$$;

create or replace function private.hook_restrict_hawala_signup(event jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  signup_email text := lower(event->'user'->>'email');
  eligible boolean;
begin
  select exists (
    select 1
    from private.allowed_hawala_users
    where lower(email) = signup_email
      and status = 'active'
      and (allowed_until is null or allowed_until > now())
  ) into eligible;

  if eligible then
    return '{}'::jsonb;
  end if;

  return jsonb_build_object(
    'error', jsonb_build_object(
      'http_code', 403,
      'message', 'Saad is currently available to approved Hawala employees only.'
    )
  );
end;
$$;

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

  update private.allowed_hawala_users set claimed_at = now() where id = allowed.id;
  return new;
end;
$$;

create trigger on_auth_user_created
after insert on auth.users
for each row execute function private.handle_new_hawala_user();

grant usage on schema private to authenticated, supabase_auth_admin;
grant execute on function private.is_org_member(uuid) to authenticated;
grant execute on function private.is_org_admin(uuid) to authenticated;
grant execute on function private.hook_restrict_hawala_signup(jsonb) to supabase_auth_admin;
revoke all on function private.hook_restrict_hawala_signup(jsonb) from anon, authenticated, public;
revoke all on function private.handle_new_hawala_user() from anon, authenticated, public;
revoke all on private.allowed_hawala_users from anon, authenticated, public;

alter table public.organizations enable row level security;
alter table public.memberships enable row level security;
alter table public.platform_identities enable row level security;
alter table public.agent_profiles enable row level security;
alter table public.agents enable row level security;
alter table public.agent_delegations enable row level security;
alter table public.model_connections enable row level security;
alter table public.tool_connections enable row level security;
alter table public.tasks enable row level security;
alter table public.agent_runs enable row level security;
alter table public.approvals enable row level security;
alter table public.audit_events enable row level security;

create policy "members can view their organization" on public.organizations
for select to authenticated using ((select private.is_org_member(id)));

create policy "members can view self and admins can view organization" on public.memberships
for select to authenticated using (
  user_id = (select auth.uid()) or (select private.is_org_admin(organization_id))
);

create policy "users manage their platform identities" on public.platform_identities
for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()) and (select private.is_org_member(organization_id)));

create policy "users manage their agent profile" on public.agent_profiles
for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()) and (select private.is_org_member(organization_id)));

create policy "users manage their agents" on public.agents
for all to authenticated using (owner_user_id = (select auth.uid())) with check (owner_user_id = (select auth.uid()) and (select private.is_org_member(organization_id)));

create policy "users manage their delegations" on public.agent_delegations
for all to authenticated using (owner_user_id = (select auth.uid())) with check (owner_user_id = (select auth.uid()) and (select private.is_org_member(organization_id)));

create policy "users manage their model connections" on public.model_connections
for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()) and (select private.is_org_member(organization_id)));

create policy "users manage their tool connections" on public.tool_connections
for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()) and (select private.is_org_member(organization_id)));

create policy "users manage their tasks" on public.tasks
for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()) and (select private.is_org_member(organization_id)));

create policy "users view their agent runs" on public.agent_runs
for select to authenticated using (user_id = (select auth.uid()));

create policy "users view their approvals" on public.approvals
for select to authenticated using (user_id = (select auth.uid()));

create policy "users resolve their pending approvals" on public.approvals
for update to authenticated using (user_id = (select auth.uid()) and status = 'pending')
with check (user_id = (select auth.uid()) and status in ('approved', 'denied'));

create policy "users view their audit events" on public.audit_events
for select to authenticated using (subject_user_id = (select auth.uid()));

grant select on public.organizations to authenticated;
grant select on public.memberships to authenticated;
grant select, insert, update, delete on public.platform_identities to authenticated;
grant select, insert, update, delete on public.agent_profiles to authenticated;
grant select, insert, update, delete on public.agents to authenticated;
grant select, insert, update, delete on public.agent_delegations to authenticated;
grant select, insert, update, delete on public.model_connections to authenticated;
grant select, insert, update, delete on public.tool_connections to authenticated;
grant select, insert, update, delete on public.tasks to authenticated;
grant select on public.agent_runs to authenticated;
grant select on public.approvals to authenticated;
grant update (status, resolved_at) on public.approvals to authenticated;
grant select on public.audit_events to authenticated;
