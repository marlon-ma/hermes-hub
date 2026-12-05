create table public.organization_runtime_instances (
  organization_id uuid not null references public.organizations(id) on delete cascade,
  workspace_mode text not null check (workspace_mode = 'company'),
  runtime_id uuid not null unique references public.runtime_instances(id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (organization_id, workspace_mode)
);

insert into public.organization_runtime_instances (organization_id, workspace_mode, runtime_id)
select distinct on (runtime.organization_id)
  runtime.organization_id,
  'company',
  runtime.id
from public.runtime_instances as runtime
where runtime.workspace_mode = 'company'
  and runtime.status = 'ready'
order by runtime.organization_id, runtime.created_at
on conflict (organization_id, workspace_mode) do nothing;

update public.runtime_workspace_access as access
set
  runtime_id = shared.runtime_id,
  runtime_profile = 'hawala',
  display_name = 'Ask Hawala',
  is_default = true,
  updated_at = now()
from public.organization_runtime_instances as shared
where shared.organization_id = access.organization_id
  and shared.workspace_mode = 'company'
  and access.workspace_mode = 'company';

create table public.personal_agent_setups (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  runtime_id uuid references public.runtime_instances(id) on delete restrict,
  display_name text not null check (length(display_name) between 1 and 40),
  purpose text not null default '' check (length(purpose) <= 500),
  start_mode text not null check (start_mode in ('fresh', 'hawala')),
  inherits_company_knowledge boolean not null default false,
  inherits_company_skills boolean not null default false,
  status text not null default 'provisioning'
    check (status in ('provisioning', 'ready', 'failed', 'disabled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, user_id)
);

insert into public.personal_agent_setups (
  organization_id,
  user_id,
  runtime_id,
  display_name,
  purpose,
  start_mode,
  inherits_company_knowledge,
  inherits_company_skills,
  status
)
select
  runtime.organization_id,
  runtime.user_id,
  runtime.id,
  coalesce(profile.name, 'My Saad'),
  '',
  'hawala',
  true,
  true,
  case when runtime.status = 'ready' then 'ready' else 'provisioning' end
from public.runtime_instances as runtime
left join public.agent_profiles as profile
  on profile.organization_id = runtime.organization_id
  and profile.user_id = runtime.user_id
where runtime.workspace_mode = 'personal'
on conflict (organization_id, user_id) do nothing;

alter table public.organization_runtime_instances enable row level security;
alter table public.personal_agent_setups enable row level security;

create policy "members view their shared company runtime"
on public.organization_runtime_instances
for select to authenticated
using ((select private.is_org_member(organization_id)));

create policy "users view their personal agent setup"
on public.personal_agent_setups
for select to authenticated
using (
  user_id = (select auth.uid())
  and (select private.is_org_member(organization_id))
);

revoke all on public.organization_runtime_instances from public, anon, authenticated;
revoke all on public.personal_agent_setups from public, anon, authenticated;
grant select (organization_id, workspace_mode, runtime_id)
  on public.organization_runtime_instances to authenticated;
grant select (
  id,
  organization_id,
  runtime_id,
  display_name,
  purpose,
  start_mode,
  inherits_company_knowledge,
  inherits_company_skills,
  status,
  created_at,
  updated_at
) on public.personal_agent_setups to authenticated;

create or replace function private.setup_personal_agent(
  target_organization_id uuid,
  target_name text,
  target_purpose text,
  target_start_mode text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := (select auth.uid());
  existing_runtime_id uuid;
  personal_runtime_id uuid;
  selected_worker_id uuid;
begin
  if current_user_id is null then
    raise insufficient_privilege using message = 'Authentication is required.';
  end if;
  if not (select private.is_org_member(target_organization_id)) then
    raise insufficient_privilege using message = 'Active Hawala membership is required.';
  end if;
  if length(trim(target_name)) not between 1 and 40
    or length(trim(target_purpose)) > 500
    or target_start_mode not in ('fresh', 'hawala') then
    raise check_violation using message = 'Invalid personal Agent setup.';
  end if;

  select access.runtime_id into existing_runtime_id
  from public.runtime_workspace_access as access
  where access.organization_id = target_organization_id
    and access.user_id = current_user_id
    and access.workspace_mode = 'personal'
    and access.enabled;

  if existing_runtime_id is not null then
    insert into public.personal_agent_setups (
      organization_id, user_id, runtime_id, display_name, purpose, start_mode,
      inherits_company_knowledge, inherits_company_skills, status
    ) values (
      target_organization_id, current_user_id, existing_runtime_id, trim(target_name),
      trim(target_purpose), target_start_mode, target_start_mode = 'hawala',
      target_start_mode = 'hawala',
      case when exists (
        select 1 from public.runtime_instances
        where id = existing_runtime_id and status = 'ready'
      ) then 'ready' else 'provisioning' end
    )
    on conflict (organization_id, user_id) do update set
      display_name = excluded.display_name,
      purpose = excluded.purpose,
      start_mode = excluded.start_mode,
      inherits_company_knowledge = excluded.inherits_company_knowledge,
      inherits_company_skills = excluded.inherits_company_skills,
      updated_at = now();
    return existing_runtime_id;
  end if;

  select worker.user_id into selected_worker_id
  from public.runtime_workers as worker
  where worker.organization_id = target_organization_id
    and worker.status <> 'disabled'
  order by worker.created_at
  limit 1;
  if selected_worker_id is null then
    raise object_not_in_prerequisite_state using message = 'No personal runtime worker is available.';
  end if;

  insert into public.agent_profiles (organization_id, user_id, name, profile_version)
  values (
    target_organization_id,
    current_user_id,
    trim(target_name),
    case when target_start_mode = 'hawala' then 'hawala-v1' else 'fresh-v1' end
  )
  on conflict (organization_id, user_id) do update set
    name = excluded.name,
    profile_version = excluded.profile_version,
    updated_at = now();

  insert into public.runtime_instances (
    organization_id, user_id, workspace_mode, runtime_profile, status, deployment_mode
  ) values (
    target_organization_id, current_user_id, 'personal', 'default', 'provisioning', 'dedicated'
  )
  returning id into personal_runtime_id;

  insert into public.runtime_workspace_access (
    organization_id, user_id, workspace_mode, display_name, runtime_profile,
    runtime_id, is_default
  ) values (
    target_organization_id, current_user_id, 'personal', 'My Saad', 'default',
    personal_runtime_id, false
  );

  insert into public.runtime_worker_assignments (runtime_id, worker_user_id)
  values (personal_runtime_id, selected_worker_id);

  insert into public.runtime_provisioning_requests (
    organization_id, user_id, runtime_id, workspace_mode, assigned_worker_user_id
  ) values (
    target_organization_id, current_user_id, personal_runtime_id, 'personal', selected_worker_id
  );

  insert into public.personal_agent_setups (
    organization_id, user_id, runtime_id, display_name, purpose, start_mode,
    inherits_company_knowledge, inherits_company_skills, status
  ) values (
    target_organization_id, current_user_id, personal_runtime_id, trim(target_name),
    trim(target_purpose), target_start_mode, target_start_mode = 'hawala',
    target_start_mode = 'hawala', 'provisioning'
  );

  return personal_runtime_id;
end;
$$;

revoke all on function private.setup_personal_agent(uuid, text, text, text)
  from public, anon;
grant execute on function private.setup_personal_agent(uuid, text, text, text)
  to authenticated;

create or replace function public.setup_personal_agent(
  target_organization_id uuid,
  target_name text,
  target_purpose text,
  target_start_mode text
)
returns uuid
language sql
security invoker
set search_path = ''
as $$
  select private.setup_personal_agent(
    target_organization_id,
    target_name,
    target_purpose,
    target_start_mode
  );
$$;

revoke all on function public.setup_personal_agent(uuid, text, text, text)
  from public, anon;
grant execute on function public.setup_personal_agent(uuid, text, text, text)
  to authenticated;

create or replace function private.sync_personal_agent_setup_status()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.workspace_mode = 'personal' and new.status is distinct from old.status then
    update public.personal_agent_setups
    set
      status = case
        when new.status = 'ready' then 'ready'
        when new.status in ('unhealthy', 'deleting') then 'failed'
        else 'provisioning'
      end,
      updated_at = now()
    where runtime_id = new.id;
  end if;
  return new;
end;
$$;

revoke all on function private.sync_personal_agent_setup_status()
  from public, anon, authenticated;

create trigger sync_personal_agent_setup_status
after update of status on public.runtime_instances
for each row execute function private.sync_personal_agent_setup_status();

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

  select shared.runtime_id into company_runtime_id
  from public.organization_runtime_instances as shared
  join public.runtime_instances as runtime on runtime.id = shared.runtime_id
  where shared.organization_id = '00000000-0000-4000-8000-000000000001'
    and shared.workspace_mode = 'company'
    and runtime.status = 'ready';

  if company_runtime_id is null then
    raise object_not_in_prerequisite_state using message = 'Hawala Company Brain is not ready.';
  end if;

  insert into public.memberships (organization_id, user_id, employee_id, role)
  values ('00000000-0000-4000-8000-000000000001', new.id, allowed.hawala_employee_id, allowed.role);

  insert into public.agent_profiles (organization_id, user_id)
  values ('00000000-0000-4000-8000-000000000001', new.id);

  insert into public.runtime_workspace_access (
    organization_id, user_id, workspace_mode, display_name, runtime_profile, runtime_id, is_default
  ) values (
    '00000000-0000-4000-8000-000000000001', new.id, 'company', 'Ask Hawala',
    'hawala', company_runtime_id, true
  );

  update private.allowed_hawala_users set claimed_at = now() where id = allowed.id;
  return new;
end;
$$;

revoke all on function private.handle_new_hawala_user() from anon, authenticated, public;
