create table public.runtime_provisioning_requests (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  workspace_mode text not null check (workspace_mode in ('company', 'personal')),
  assigned_worker_user_id uuid references public.runtime_workers(user_id) on delete set null,
  status text not null default 'pending'
    check (status in ('pending', 'claimed', 'ready', 'failed', 'cancelled')),
  attempt_count integer not null default 0 check (attempt_count between 0 and 10),
  claimed_at timestamptz,
  completed_at timestamptz,
  error_code text check (error_code is null or error_code ~ '^[a-z0-9_]{1,80}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (runtime_id),
  unique (organization_id, user_id, workspace_mode)
);

create index runtime_provisioning_worker_queue_idx
  on public.runtime_provisioning_requests (assigned_worker_user_id, status, created_at)
  where status in ('pending', 'claimed');
create index runtime_provisioning_owner_idx
  on public.runtime_provisioning_requests (user_id, created_at desc);

create or replace function private.enforce_runtime_provisioning_transition()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.organization_id <> new.organization_id
    or old.user_id <> new.user_id
    or old.runtime_id <> new.runtime_id
    or old.workspace_mode <> new.workspace_mode
    or old.assigned_worker_user_id is distinct from new.assigned_worker_user_id
    or old.created_at <> new.created_at then
    raise insufficient_privilege using message = 'Runtime provisioning identity is immutable.';
  end if;

  if old.status = 'pending' and new.status = 'claimed' then
    new.attempt_count := old.attempt_count + 1;
    new.claimed_at := now();
    new.completed_at := null;
    new.error_code := null;
  elsif old.status = 'claimed' and new.status in ('ready', 'failed') then
    new.completed_at := now();
  elsif old.status = 'failed' and new.status = 'claimed' and old.attempt_count < 10 then
    new.attempt_count := old.attempt_count + 1;
    new.claimed_at := now();
    new.completed_at := null;
    new.error_code := null;
  else
    raise insufficient_privilege using message = 'Invalid runtime provisioning transition.';
  end if;
  new.updated_at := now();
  return new;
end;
$$;

revoke all on function private.enforce_runtime_provisioning_transition()
  from public, anon, authenticated;

create trigger enforce_runtime_provisioning_transition
before update on public.runtime_provisioning_requests
for each row execute function private.enforce_runtime_provisioning_transition();

alter table public.runtime_provisioning_requests enable row level security;

create policy "users view their runtime provisioning status"
on public.runtime_provisioning_requests
for select to authenticated
using (user_id = (select auth.uid()));

create policy "assigned workers view runtime provisioning requests"
on public.runtime_provisioning_requests
for select to authenticated
using (
  assigned_worker_user_id = (select auth.uid())
  and (select private.runtime_worker_serves_runtime(runtime_id))
);

create policy "assigned workers update runtime provisioning requests"
on public.runtime_provisioning_requests
for update to authenticated
using (
  assigned_worker_user_id = (select auth.uid())
  and (select private.runtime_worker_serves_runtime(runtime_id))
)
with check (
  assigned_worker_user_id = (select auth.uid())
  and (select private.runtime_worker_serves_runtime(runtime_id))
);

create policy "assigned workers update runtime instance readiness"
on public.runtime_instances
for update to authenticated
using ((select private.runtime_worker_serves_runtime(id)))
with check ((select private.runtime_worker_serves_runtime(id)));

revoke all on public.runtime_provisioning_requests from public, anon, authenticated;
grant select (
  id,
  organization_id,
  user_id,
  runtime_id,
  workspace_mode,
  assigned_worker_user_id,
  status,
  attempt_count,
  claimed_at,
  completed_at,
  error_code,
  created_at,
  updated_at
) on public.runtime_provisioning_requests to authenticated;
grant update (status, error_code)
  on public.runtime_provisioning_requests to authenticated;
grant update (
  status,
  host_ref,
  container_ref,
  volume_ref,
  last_seen_at,
  updated_at
) on public.runtime_instances to authenticated;

create or replace function private.handle_new_hawala_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  allowed private.allowed_hawala_users%rowtype;
  company_runtime_id uuid;
  personal_runtime_id uuid;
  selected_worker_id uuid;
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

  select worker.user_id into selected_worker_id
  from public.runtime_workers as worker
  where worker.organization_id = '00000000-0000-4000-8000-000000000001'
    and worker.status <> 'disabled'
  order by worker.created_at
  limit 1;

  insert into public.memberships (organization_id, user_id, employee_id, role)
  values ('00000000-0000-4000-8000-000000000001', new.id, allowed.hawala_employee_id, allowed.role);

  insert into public.agent_profiles (organization_id, user_id)
  values ('00000000-0000-4000-8000-000000000001', new.id);

  insert into public.runtime_instances (
    organization_id, user_id, workspace_mode, runtime_profile, status, deployment_mode
  ) values (
    '00000000-0000-4000-8000-000000000001', new.id, 'company', 'hawala', 'provisioning', 'dedicated'
  ) returning id into company_runtime_id;

  insert into public.runtime_instances (
    organization_id, user_id, workspace_mode, runtime_profile, status, deployment_mode
  ) values (
    '00000000-0000-4000-8000-000000000001', new.id, 'personal', 'default', 'provisioning', 'dedicated'
  ) returning id into personal_runtime_id;

  insert into public.runtime_workspace_access (
    organization_id, user_id, workspace_mode, display_name, runtime_profile, runtime_id, is_default
  ) values
    ('00000000-0000-4000-8000-000000000001', new.id, 'company', 'Company', 'hawala', company_runtime_id, true),
    ('00000000-0000-4000-8000-000000000001', new.id, 'personal', 'Personal', 'default', personal_runtime_id, false);

  insert into public.runtime_worker_assignments (runtime_id, worker_user_id)
  select runtime_ids.runtime_id, worker.user_id
  from unnest(array[company_runtime_id, personal_runtime_id]) as runtime_ids(runtime_id)
  cross join public.runtime_workers as worker
  where worker.organization_id = '00000000-0000-4000-8000-000000000001'
    and worker.status <> 'disabled'
  on conflict (runtime_id, worker_user_id) do nothing;

  insert into public.runtime_provisioning_requests (
    organization_id, user_id, runtime_id, workspace_mode, assigned_worker_user_id
  ) values
    ('00000000-0000-4000-8000-000000000001', new.id, company_runtime_id, 'company', selected_worker_id),
    ('00000000-0000-4000-8000-000000000001', new.id, personal_runtime_id, 'personal', selected_worker_id);

  update private.allowed_hawala_users set claimed_at = now() where id = allowed.id;
  return new;
end;
$$;

revoke all on function private.handle_new_hawala_user() from anon, authenticated, public;
