-- Know Yourself: personal chat-archive import jobs.
--
-- A row is one import of official AI-chat exports (Claude / ChatGPT / Gemini
-- Takeout / Claude Code JSONL) into the owner's private runtime container.
-- The Hub stages the uploaded files on the host and inserts the row; the
-- Runtime Worker claims it, copies files + the personal_import package into
-- the personal container, and drives the two-stage pipeline
-- (archive -> distill), mirroring <job-dir>/progress.json into `progress`.
--
-- Trust domain: personal. This mirrors runtime_connection_jobs — the insert
-- trigger pins the row to the caller's own ready personal runtime so the
-- worker-side RLS (runtime_worker_serves_runtime) scopes exactly like every
-- other personal job table.

create table public.personal_import_jobs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  runtime_id uuid references public.runtime_instances(id) on delete restrict,
  status text not null default 'uploaded'
    check (status in ('uploaded', 'archiving', 'archived', 'distilling', 'done', 'failed')),
  sources jsonb not null default '[]'::jsonb,
  counts jsonb not null default '{}'::jsonb,
  progress jsonb not null default '{}'::jsonb,
  sensitivity_policy text not null default 'strict'
    check (sensitivity_policy in ('strict', 'personal')),
  facts_retained integer check (facts_retained is null or facts_retained >= 0),
  error text check (error is null or char_length(error) <= 2000),
  staging_path text check (staging_path is null or char_length(staging_path) <= 512),
  claimed_by uuid references public.runtime_workers(user_id) on delete set null,
  claimed_at timestamptz,
  lease_expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (jsonb_typeof(sources) = 'array'),
  check (jsonb_typeof(counts) = 'object'),
  check (jsonb_typeof(progress) = 'object'),
  check (octet_length(sources::text) <= 4000),
  check (octet_length(counts::text) <= 8000),
  check (octet_length(progress::text) <= 20000)
);

create index personal_import_jobs_owner_idx
  on public.personal_import_jobs (user_id, created_at desc);

create index personal_import_jobs_worker_queue_idx
  on public.personal_import_jobs (runtime_id, status, created_at)
  where status in ('uploaded', 'archiving', 'archived', 'distilling');

create or replace function private.assign_personal_import_runtime()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  resolved_runtime_id uuid;
begin
  if new.user_id <> (select auth.uid()) then
    raise insufficient_privilege using message = 'Import jobs must belong to the current user.';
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

revoke all on function private.assign_personal_import_runtime()
  from public, anon, authenticated;

create trigger assign_personal_import_runtime
before insert on public.personal_import_jobs
for each row execute function private.assign_personal_import_runtime();

-- Two callers may update a row, with very different rights:
--   * the owner: only to request another distillation pass on an already
--     archived (or finished/failed) job — the trigger forces the row back to
--     the claimable 'archived' shape and refuses everything else;
--   * the serving Runtime Worker: claims and drives status/progress, and may
--     only claim for itself.
-- Unlike connection jobs this queue has multi-stage statuses, so the full
-- transition matrix lives with the worker; the trigger pins identity and the
-- owner's narrow re-run path.
create or replace function private.enforce_personal_import_job_transition()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.organization_id <> new.organization_id
    or old.user_id <> new.user_id
    or old.runtime_id is distinct from new.runtime_id
    or old.staging_path is distinct from new.staging_path
    or old.created_at <> new.created_at then
    raise insufficient_privilege using message = 'Import job identity is immutable.';
  end if;

  if (select auth.uid()) = old.user_id then
    if old.status not in ('archived', 'done', 'failed') or new.status <> 'archived' then
      raise insufficient_privilege using message = 'Only a finished import can be distilled again.';
    end if;
    -- Force the claimable shape regardless of what the caller sent.
    new.claimed_by := null;
    new.claimed_at := null;
    new.lease_expires_at := null;
    new.error := null;
    new.counts := old.counts;
    new.sources := old.sources;
    new.facts_retained := old.facts_retained;
  elsif (select private.runtime_worker_serves_runtime(old.runtime_id)) then
    if new.claimed_by is not null and new.claimed_by is distinct from (select auth.uid()) then
      raise insufficient_privilege using message = 'A Runtime Worker can only claim a job for itself.';
    end if;
  else
    raise insufficient_privilege using message = 'Invalid import job update.';
  end if;

  new.updated_at := now();
  return new;
end;
$$;

revoke all on function private.enforce_personal_import_job_transition()
  from public, anon, authenticated;

create trigger enforce_personal_import_job_transition
before update on public.personal_import_jobs
for each row execute function private.enforce_personal_import_job_transition();

alter table public.personal_import_jobs enable row level security;

create policy "users create their import jobs"
on public.personal_import_jobs
for insert to authenticated
with check (
  user_id = (select auth.uid())
  and (select private.is_org_member(organization_id))
);

create policy "users view their import jobs"
on public.personal_import_jobs
for select to authenticated
using (
  user_id = (select auth.uid())
  and (select private.is_org_member(organization_id))
);

create policy "users request another distillation"
on public.personal_import_jobs
for update to authenticated
using (
  user_id = (select auth.uid())
  and (select private.is_org_member(organization_id))
)
with check (
  user_id = (select auth.uid())
  and (select private.is_org_member(organization_id))
);

create policy "workers view assigned import jobs"
on public.personal_import_jobs
for select to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)));

create policy "workers claim and drive assigned import jobs"
on public.personal_import_jobs
for update to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)))
with check ((select private.runtime_worker_serves_runtime(runtime_id)));

revoke all on public.personal_import_jobs from public, anon, authenticated;
grant select (
  id,
  organization_id,
  user_id,
  runtime_id,
  status,
  sources,
  counts,
  progress,
  sensitivity_policy,
  facts_retained,
  error,
  staging_path,
  claimed_by,
  claimed_at,
  lease_expires_at,
  created_at,
  updated_at
) on public.personal_import_jobs to authenticated;
-- `id` is granted so the Hub can key the staging directory and the row by the
-- same UUID (the upload is written to disk before the row exists).
grant insert (
  id,
  organization_id,
  user_id,
  sensitivity_policy,
  staging_path
) on public.personal_import_jobs to authenticated;
grant update (
  status,
  sources,
  counts,
  progress,
  sensitivity_policy,
  facts_retained,
  error,
  claimed_by,
  claimed_at,
  lease_expires_at,
  updated_at
) on public.personal_import_jobs to authenticated;
