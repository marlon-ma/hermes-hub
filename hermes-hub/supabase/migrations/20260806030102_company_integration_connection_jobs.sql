create table public.company_integration_jobs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  provider text not null check (provider in ('github', 'notion', 'intercom')),
  operation text not null check (
    operation in ('status', 'authorize_start', 'authorize_complete', 'connect_token', 'set_enabled', 'revoke')
  ),
  request jsonb not null default '{}'::jsonb check (
    jsonb_typeof(request) = 'object'
    and octet_length(request::text) <= 20000
  ),
  result jsonb not null default '{}'::jsonb check (
    jsonb_typeof(result) = 'object'
    and octet_length(result::text) <= 20000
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

create index company_integration_jobs_worker_queue_idx
  on public.company_integration_jobs (runtime_id, status, created_at)
  where status in ('queued', 'running');

create index company_integration_jobs_provider_history_idx
  on public.company_integration_jobs (organization_id, provider, created_at desc);

create index company_integration_jobs_claimed_by_idx
  on public.company_integration_jobs (claimed_by)
  where claimed_by is not null;

create index company_integration_jobs_created_by_idx
  on public.company_integration_jobs (created_by);

create unique index company_integration_jobs_one_active_idx
  on public.company_integration_jobs (organization_id, provider)
  where status in ('queued', 'running');

create or replace function private.assign_company_integration_runtime()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  shared_runtime_id uuid;
begin
  if new.created_by <> (select auth.uid())
    or not (select private.can_manage_company_brain(new.organization_id)) then
    raise insufficient_privilege using message = 'Company Brain operator access is required.';
  end if;

  select shared.runtime_id into shared_runtime_id
  from public.organization_runtime_instances as shared
  join public.runtime_instances as runtime on runtime.id = shared.runtime_id
  where shared.organization_id = new.organization_id
    and shared.workspace_mode = 'company'
    and runtime.workspace_mode = 'company'
    and runtime.status = 'ready';

  if shared_runtime_id is null then
    raise object_not_in_prerequisite_state using message = 'Company Brain runtime is not ready.';
  end if;
  new.runtime_id := shared_runtime_id;
  return new;
end;
$$;

revoke all on function private.assign_company_integration_runtime()
  from public, anon, authenticated;

create trigger assign_company_integration_runtime
before insert on public.company_integration_jobs
for each row execute function private.assign_company_integration_runtime();

create or replace function private.enforce_company_integration_job_transition()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.organization_id <> new.organization_id
    or old.runtime_id <> new.runtime_id
    or old.provider <> new.provider
    or old.operation <> new.operation
    or old.created_by <> new.created_by
    or old.created_at <> new.created_at then
    raise insufficient_privilege using message = 'Company integration job identity is immutable.';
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
    -- OAuth codes and access tokens must not survive job completion.
    new.request := '{}'::jsonb;
  else
    raise insufficient_privilege using message = 'Invalid company integration job transition.';
  end if;

  new.updated_at := now();
  return new;
end;
$$;

revoke all on function private.enforce_company_integration_job_transition()
  from public, anon, authenticated;

create trigger enforce_company_integration_job_transition
before update on public.company_integration_jobs
for each row execute function private.enforce_company_integration_job_transition();

alter table public.company_integration_jobs enable row level security;

create policy "company operators create integration jobs"
on public.company_integration_jobs
for insert to authenticated
with check (
  created_by = (select auth.uid())
  and (select private.can_manage_company_brain(organization_id))
);

create policy "company operators view integration jobs"
on public.company_integration_jobs
for select to authenticated
using ((select private.can_manage_company_brain(organization_id)));

create policy "runtime workers view company integration jobs"
on public.company_integration_jobs
for select to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)));

create policy "runtime workers claim and finish company integration jobs"
on public.company_integration_jobs
for update to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)))
with check (
  (select private.runtime_worker_serves_runtime(runtime_id))
  and claimed_by = (select auth.uid())
);

create policy "runtime workers update company integration health"
on public.company_integrations
for update to authenticated
using ((select private.runtime_worker_serves_org(organization_id)))
with check ((select private.runtime_worker_serves_org(organization_id)));

revoke all on public.company_integration_jobs from public, anon, authenticated;
grant select (
  id, organization_id, runtime_id, provider, operation, request, result,
  status, claimed_by, claimed_at, lease_expires_at, completed_at, error_code,
  created_by, created_at, updated_at
) on public.company_integration_jobs to authenticated;
grant insert (
  organization_id, runtime_id, provider, operation, request, created_by
) on public.company_integration_jobs to authenticated;
grant update (
  request, result, status, claimed_by, claimed_at, lease_expires_at,
  completed_at, error_code, updated_at
) on public.company_integration_jobs to authenticated;

insert into public.audit_events (
  organization_id, subject_user_id, actor_type, actor_id, event_type,
  object_type, object_id, metadata
)
select
  '00000000-0000-4000-8000-000000000001',
  users.id,
  'system',
  'migration',
  'company_brain.integrations.control_plane_ready',
  'company_brain',
  '00000000-0000-4000-8000-000000000001',
  '{}'::jsonb
from auth.users as users
where lower(users.email) = 'admin@example.com'
limit 1;
