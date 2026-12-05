create table public.organization_model_connections (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  provider text not null check (provider ~ '^[a-z0-9][a-z0-9_-]{0,39}$'),
  display_name text not null check (length(display_name) between 1 and 80),
  broker_reference text,
  default_model text,
  status public.connection_status not null default 'needs_auth',
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, provider)
);

create table public.organization_model_policies (
  organization_id uuid primary key references public.organizations(id) on delete cascade,
  company_workspace_personal_override boolean not null default false,
  personal_workspace_company_sponsorship boolean not null default true,
  personal_workspace_personal_override boolean not null default true,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

create table public.workspace_model_preferences (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  workspace_mode text not null check (workspace_mode in ('company', 'personal')),
  model_source text not null default 'company' check (model_source in ('company', 'personal')),
  personal_model_connection_id uuid references public.model_connections(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, user_id, workspace_mode),
  check (
    (model_source = 'company' and personal_model_connection_id is null)
    or (model_source = 'personal' and personal_model_connection_id is not null)
  )
);

create index organization_model_connections_status_idx
  on public.organization_model_connections (organization_id, status, provider);
create index workspace_model_preferences_user_idx
  on public.workspace_model_preferences (user_id, organization_id, workspace_mode);
create index workspace_model_preferences_personal_connection_idx
  on public.workspace_model_preferences (personal_model_connection_id)
  where personal_model_connection_id is not null;

insert into public.organization_model_policies (organization_id)
select id from public.organizations
on conflict (organization_id) do nothing;

insert into public.organization_model_connections (
  organization_id,
  provider,
  display_name,
  status
)
values (
  '00000000-0000-4000-8000-000000000001',
  'openai',
  'Hawala managed',
  'needs_auth'
)
on conflict (organization_id, provider) do nothing;

insert into public.workspace_model_preferences (
  organization_id,
  user_id,
  workspace_mode,
  model_source
)
select
  access.organization_id,
  access.user_id,
  access.workspace_mode,
  'company'
from public.runtime_workspace_access as access
where access.enabled
on conflict (organization_id, user_id, workspace_mode) do nothing;

create or replace function private.can_select_workspace_model(
  target_organization_id uuid,
  target_user_id uuid,
  target_workspace_mode text,
  target_model_source text,
  target_personal_connection_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when target_user_id <> (select auth.uid()) then false
    when not (select private.is_org_member(target_organization_id)) then false
    when target_model_source = 'company' and target_workspace_mode = 'company' then true
    when target_model_source = 'company' and target_workspace_mode = 'personal' then exists (
      select 1 from public.organization_model_policies as policy
      where policy.organization_id = target_organization_id
        and policy.personal_workspace_company_sponsorship
    )
    when target_model_source = 'personal' then
      exists (
        select 1 from public.model_connections as connection
        where connection.id = target_personal_connection_id
          and connection.organization_id = target_organization_id
          and connection.user_id = target_user_id
          and connection.status = 'connected'
      )
      and exists (
        select 1 from public.organization_model_policies as policy
        where policy.organization_id = target_organization_id
          and (
            (target_workspace_mode = 'personal' and policy.personal_workspace_personal_override)
            or (target_workspace_mode = 'company' and policy.company_workspace_personal_override)
          )
      )
    else false
  end;
$$;

grant execute on function private.can_select_workspace_model(uuid, uuid, text, text, uuid)
  to authenticated;

create or replace function private.seed_workspace_model_preference()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.workspace_model_preferences (
    organization_id,
    user_id,
    workspace_mode,
    model_source
  ) values (
    new.organization_id,
    new.user_id,
    new.workspace_mode,
    'company'
  )
  on conflict (organization_id, user_id, workspace_mode) do nothing;
  return new;
end;
$$;

revoke all on function private.seed_workspace_model_preference() from public, anon, authenticated;

create trigger seed_workspace_model_preference
after insert on public.runtime_workspace_access
for each row execute function private.seed_workspace_model_preference();

alter table public.organization_model_connections enable row level security;
alter table public.organization_model_policies enable row level security;
alter table public.workspace_model_preferences enable row level security;

create policy "members view company model status" on public.organization_model_connections
for select to authenticated
using ((select private.is_org_member(organization_id)));

create policy "admins manage company model connections" on public.organization_model_connections
for all to authenticated
using ((select private.is_org_admin(organization_id)))
with check ((select private.is_org_admin(organization_id)));

create policy "members view model policy" on public.organization_model_policies
for select to authenticated
using ((select private.is_org_member(organization_id)));

create policy "admins update model policy" on public.organization_model_policies
for update to authenticated
using ((select private.is_org_admin(organization_id)))
with check ((select private.is_org_admin(organization_id)));

create policy "users view their workspace model preferences" on public.workspace_model_preferences
for select to authenticated
using (
  user_id = (select auth.uid())
  and (select private.is_org_member(organization_id))
);

create policy "users create workspace model preferences" on public.workspace_model_preferences
for insert to authenticated
with check ((select private.can_select_workspace_model(
  organization_id,
  user_id,
  workspace_mode,
  model_source,
  personal_model_connection_id
)));

create policy "users update their workspace model preferences" on public.workspace_model_preferences
for update to authenticated
using (user_id = (select auth.uid()))
with check ((select private.can_select_workspace_model(
  organization_id,
  user_id,
  workspace_mode,
  model_source,
  personal_model_connection_id
)));

revoke all on public.organization_model_connections from public, anon, authenticated;
revoke all on public.organization_model_policies from public, anon, authenticated;
revoke all on public.workspace_model_preferences from public, anon, authenticated;

grant select (id, organization_id, provider, display_name, default_model, status, updated_at)
  on public.organization_model_connections to authenticated;
grant insert (organization_id, provider, display_name, broker_reference, default_model, status, created_by)
  on public.organization_model_connections to authenticated;
grant update (display_name, broker_reference, default_model, status, updated_at)
  on public.organization_model_connections to authenticated;
grant select on public.organization_model_policies to authenticated;
grant update (
  company_workspace_personal_override,
  personal_workspace_company_sponsorship,
  personal_workspace_personal_override,
  updated_by,
  updated_at
) on public.organization_model_policies to authenticated;
grant select, insert on public.workspace_model_preferences to authenticated;
grant update (model_source, personal_model_connection_id, updated_at)
  on public.workspace_model_preferences to authenticated;
