create table public.runtime_connection_jobs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  runtime_id uuid references public.runtime_instances(id) on delete restrict,
  provider text not null check (provider in ('google_workspace')),
  operation text not null check (operation in ('status', 'authorize_start', 'authorize_complete', 'revoke')),
  request jsonb not null default '{}'::jsonb,
  result jsonb not null default '{}'::jsonb,
  status text not null default 'queued'
    check (status in ('queued', 'running', 'completed', 'failed', 'cancelled')),
  claimed_by uuid references public.runtime_workers(user_id) on delete set null,
  claimed_at timestamptz,
  lease_expires_at timestamptz,
  completed_at timestamptz,
  error_code text check (error_code is null or error_code ~ '^[a-z0-9_]{1,80}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (jsonb_typeof(request) = 'object'),
  check (jsonb_typeof(result) = 'object'),
  check (octet_length(request::text) <= 20000),
  check (octet_length(result::text) <= 20000)
);

create index runtime_connection_jobs_runtime_queue_idx
  on public.runtime_connection_jobs (runtime_id, status, created_at)
  where status in ('queued', 'running');

create index runtime_connection_jobs_owner_provider_idx
  on public.runtime_connection_jobs (user_id, provider, created_at desc);

create unique index runtime_connection_jobs_one_active_idx
  on public.runtime_connection_jobs (user_id, provider)
  where status in ('queued', 'running');

create or replace function private.assign_personal_connection_runtime()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  resolved_runtime_id uuid;
begin
  if new.user_id <> (select auth.uid()) then
    raise insufficient_privilege using message = 'Connection jobs must belong to the current user.';
  end if;

  select access.runtime_id into resolved_runtime_id
  from public.runtime_workspace_access as access
  join public.runtime_instances as runtime on runtime.id = access.runtime_id
  where access.organization_id = new.organization_id
    and access.user_id = new.user_id
    and access.workspace_mode = 'personal'
    and access.enabled
    and runtime.workspace_mode = 'personal'
    and runtime.user_id = new.user_id
    and runtime.status = 'ready';

  if resolved_runtime_id is null then
    raise object_not_in_prerequisite_state using message = 'Your Personal Saad is not ready.';
  end if;

  new.runtime_id := resolved_runtime_id;
  return new;
end;
$$;

revoke all on function private.assign_personal_connection_runtime()
  from public, anon, authenticated;

create trigger assign_personal_connection_runtime
before insert on public.runtime_connection_jobs
for each row execute function private.assign_personal_connection_runtime();

create or replace function private.enforce_runtime_connection_job_transition()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.organization_id <> new.organization_id
    or old.user_id <> new.user_id
    or old.runtime_id <> new.runtime_id
    or old.provider <> new.provider
    or old.operation <> new.operation
    or old.created_at <> new.created_at then
    raise insufficient_privilege using message = 'Connection job identity is immutable.';
  end if;

  if old.status = 'queued' and new.status = 'running' then
    if new.claimed_by is distinct from (select auth.uid()) then
      raise insufficient_privilege using message = 'A Runtime Worker can only claim a job for itself.';
    end if;
    new.claimed_at := now();
    new.completed_at := null;
    new.error_code := null;
    new.result := '{}'::jsonb;
  elsif old.status = 'running' and new.status in ('completed', 'failed') then
    if old.claimed_by is distinct from (select auth.uid())
      or new.claimed_by is distinct from old.claimed_by then
      raise insufficient_privilege using message = 'Only the claiming Runtime Worker can finish this job.';
    end if;
    new.completed_at := now();
    new.lease_expires_at := null;
    new.request := '{}'::jsonb;
  else
    raise insufficient_privilege using message = 'Invalid connection job transition.';
  end if;

  new.updated_at := now();
  return new;
end;
$$;

revoke all on function private.enforce_runtime_connection_job_transition()
  from public, anon, authenticated;

create trigger enforce_runtime_connection_job_transition
before update on public.runtime_connection_jobs
for each row execute function private.enforce_runtime_connection_job_transition();

alter table public.runtime_connection_jobs enable row level security;

create policy "users create their personal connection jobs"
on public.runtime_connection_jobs
for insert to authenticated
with check (
  user_id = (select auth.uid())
  and (select private.is_org_member(organization_id))
);

create policy "users view their personal connection jobs"
on public.runtime_connection_jobs
for select to authenticated
using (
  user_id = (select auth.uid())
  and (select private.is_org_member(organization_id))
);

create policy "workers view assigned connection jobs"
on public.runtime_connection_jobs
for select to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)));

create policy "workers claim and finish assigned connection jobs"
on public.runtime_connection_jobs
for update to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)))
with check (
  (select private.runtime_worker_serves_runtime(runtime_id))
  and claimed_by = (select auth.uid())
);

revoke all on public.runtime_connection_jobs from public, anon, authenticated;
grant select (
  id,
  organization_id,
  user_id,
  runtime_id,
  provider,
  operation,
  request,
  result,
  status,
  claimed_by,
  claimed_at,
  lease_expires_at,
  completed_at,
  error_code,
  created_at,
  updated_at
) on public.runtime_connection_jobs to authenticated;
grant insert (
  organization_id,
  user_id,
  provider,
  operation,
  request
) on public.runtime_connection_jobs to authenticated;
grant update (
  status,
  claimed_by,
  claimed_at,
  lease_expires_at,
  completed_at,
  request,
  result,
  error_code,
  updated_at
) on public.runtime_connection_jobs to authenticated;
