create table public.runtime_workers (
  user_id uuid primary key references auth.users(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  name text not null,
  runtime_profile text not null,
  status text not null default 'offline' check (status in ('online', 'offline', 'disabled')),
  last_seen_at timestamptz,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.runtime_jobs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  conversation_id text not null check (length(conversation_id) between 1 and 64),
  session_id text not null check (length(session_id) between 1 and 160),
  message text not null check (length(message) between 1 and 20000),
  status text not null default 'queued' check (status in ('queued', 'running', 'completed', 'failed', 'cancelled')),
  claimed_by uuid references public.runtime_workers(user_id) on delete set null,
  claimed_at timestamptz,
  lease_expires_at timestamptz,
  completed_at timestamptz,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.runtime_job_events (
  id bigint generated always as identity primary key,
  job_id uuid not null references public.runtime_jobs(id) on delete cascade,
  sequence integer not null check (sequence >= 0),
  event_name text not null check (length(event_name) between 1 and 80),
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique (job_id, sequence)
);

create index runtime_workers_org_last_seen_idx
  on public.runtime_workers (organization_id, last_seen_at desc);

create index runtime_jobs_queue_idx
  on public.runtime_jobs (status, created_at)
  where status in ('queued', 'running');

create index runtime_jobs_user_created_idx
  on public.runtime_jobs (user_id, created_at desc);

create index runtime_job_events_job_sequence_idx
  on public.runtime_job_events (job_id, sequence);

create or replace function private.is_runtime_worker()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.runtime_workers
    where user_id = (select auth.uid())
      and status <> 'disabled'
  );
$$;

create or replace function private.runtime_worker_serves_org(target_organization_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.runtime_workers
    where user_id = (select auth.uid())
      and organization_id = target_organization_id
      and status <> 'disabled'
  );
$$;

grant execute on function private.is_runtime_worker() to authenticated;
grant execute on function private.runtime_worker_serves_org(uuid) to authenticated;

alter table public.runtime_workers enable row level security;
alter table public.runtime_jobs enable row level security;
alter table public.runtime_job_events enable row level security;

create policy "members view organization runtime workers" on public.runtime_workers
for select to authenticated
using (
  user_id = (select auth.uid())
  or (select private.is_org_member(organization_id))
);

create policy "runtime workers update their heartbeat" on public.runtime_workers
for update to authenticated
using (user_id = (select auth.uid()))
with check (user_id = (select auth.uid()));

create policy "users create their runtime jobs" on public.runtime_jobs
for insert to authenticated
with check (
  user_id = (select auth.uid())
  and (select private.is_org_member(organization_id))
);

create policy "users view their runtime jobs" on public.runtime_jobs
for select to authenticated
using (user_id = (select auth.uid()));

create policy "runtime workers view organization jobs" on public.runtime_jobs
for select to authenticated
using ((select private.runtime_worker_serves_org(organization_id)));

create policy "runtime workers claim and complete jobs" on public.runtime_jobs
for update to authenticated
using ((select private.runtime_worker_serves_org(organization_id)))
with check (
  (select private.runtime_worker_serves_org(organization_id))
  and claimed_by = (select auth.uid())
);

create policy "users view their runtime job events" on public.runtime_job_events
for select to authenticated
using (
  job_id in (
    select id from public.runtime_jobs where user_id = (select auth.uid())
  )
);

create policy "runtime workers view claimed job events" on public.runtime_job_events
for select to authenticated
using (
  (select private.is_runtime_worker())
  and job_id in (
    select id from public.runtime_jobs where claimed_by = (select auth.uid())
  )
);

create policy "runtime workers append claimed job events" on public.runtime_job_events
for insert to authenticated
with check (
  (select private.is_runtime_worker())
  and job_id in (
    select id from public.runtime_jobs where claimed_by = (select auth.uid())
  )
);

grant select on public.runtime_workers to authenticated;
grant update (last_seen_at, metadata, updated_at) on public.runtime_workers to authenticated;
grant select, insert on public.runtime_jobs to authenticated;
grant update (status, claimed_by, claimed_at, lease_expires_at, completed_at, error, updated_at)
  on public.runtime_jobs to authenticated;
grant select, insert on public.runtime_job_events to authenticated;
grant usage, select on sequence public.runtime_job_events_id_seq to authenticated;

-- The project-wide RLS event trigger is internal DDL infrastructure, not a Data API endpoint.
revoke all on function public.rls_auto_enable() from public, anon, authenticated;
