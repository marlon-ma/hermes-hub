-- Takeout: "Export my workspace" (audit item, completeness dimension).
--
-- One row per user, reused across requests (like personal_offboardings). The
-- Hub enqueues via a definer RPC; the host worker claims the row, tars the
-- workspace out of the container READ-only (nothing is staged inside), encrypts
-- it to a one-time passphrase, and drops the archive where the Hub can serve it
-- behind a signed, expiring download route.
--
-- Passphrase secrecy model: the worker writes the passphrase into the row; the
-- `authenticated` column grants below deliberately exclude it, so no PostgREST
-- caller can read it back. Only service_role (the Hub's reveal path) can select
-- it — the reveal endpoint returns it exactly once and nulls the column.

create table public.personal_exports (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  runtime_id uuid references public.runtime_instances(id) on delete set null,
  status text not null default 'pending'
    check (status in ('pending', 'running', 'ready', 'failed', 'expired')),
  error_code text check (error_code is null or error_code ~ '^[a-z0-9_]{1,80}$'),
  -- Written by the worker after encryption; revealed once by the Hub, then null.
  passphrase text check (passphrase is null or length(passphrase) between 8 and 200),
  passphrase_revealed_at timestamptz,
  size_bytes bigint check (size_bytes is null or size_bytes >= 0),
  expires_at timestamptz,
  claimed_by uuid references public.runtime_workers(user_id) on delete set null,
  claimed_at timestamptz,
  lease_expires_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, user_id)
);

create index personal_exports_worker_queue_idx
  on public.personal_exports (status, created_at)
  where status in ('pending', 'running');
create index personal_exports_expiry_idx
  on public.personal_exports (expires_at)
  where status = 'ready';

alter table public.personal_exports enable row level security;

create policy "users view their own export"
on public.personal_exports
for select to authenticated
using (user_id = (select auth.uid()) and (select private.is_org_member(organization_id)));

create policy "runtime workers view exports"
on public.personal_exports
for select to authenticated
using ((select private.runtime_worker_serves_org(organization_id)));

create policy "runtime workers progress exports"
on public.personal_exports
for update to authenticated
using ((select private.runtime_worker_serves_org(organization_id)))
with check ((select private.runtime_worker_serves_org(organization_id)));

revoke all on public.personal_exports from public, anon, authenticated;
-- NOTE: `passphrase` is intentionally absent from this grant. See header.
grant select (
  id, organization_id, user_id, runtime_id, status, error_code,
  passphrase_revealed_at, size_bytes, expires_at, claimed_by, claimed_at,
  lease_expires_at, completed_at, created_at, updated_at
) on public.personal_exports to authenticated;
grant update (
  status, error_code, passphrase, size_bytes, expires_at,
  claimed_by, claimed_at, lease_expires_at, completed_at, updated_at
) on public.personal_exports to authenticated;
-- service_role has COLUMN-LEVEL grants in this schema; grant explicitly
-- (the Hub's reveal path reads and nulls the passphrase with this role).
grant select, update on public.personal_exports to service_role;

-- Hub entry point. Idempotent while a job is in flight; a finished (ready /
-- failed / expired) row is reset to pending so "Prepare export" always works.
create or replace function public.request_personal_export()
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := (select auth.uid());
  membership record;
  personal_runtime_id uuid;
  existing record;
  export_id uuid;
begin
  if current_user_id is null then
    raise insufficient_privilege using message = 'Authentication is required.';
  end if;

  select m.organization_id into membership
  from public.memberships as m
  where m.user_id = current_user_id and m.status = 'active'
  limit 1;
  if membership is null then
    raise insufficient_privilege using message = 'Active Hawala membership is required.';
  end if;

  select r.id into personal_runtime_id
  from public.runtime_instances as r
  where r.user_id = current_user_id
    and r.organization_id = membership.organization_id
    and r.workspace_mode = 'personal';
  if personal_runtime_id is null then
    raise object_not_in_prerequisite_state
      using message = 'Set up your My Saad first — there is nothing to export yet.';
  end if;

  select e.id, e.status into existing
  from public.personal_exports as e
  where e.organization_id = membership.organization_id
    and e.user_id = current_user_id;

  if existing.status in ('pending', 'running') then
    return existing.id;
  end if;

  if existing.id is not null then
    update public.personal_exports
    set status = 'pending', error_code = null, passphrase = null,
        passphrase_revealed_at = null, size_bytes = null, expires_at = null,
        runtime_id = personal_runtime_id, claimed_by = null, claimed_at = null,
        lease_expires_at = null, completed_at = null, updated_at = now()
    where id = existing.id
    returning id into export_id;
  else
    insert into public.personal_exports (organization_id, user_id, runtime_id)
    values (membership.organization_id, current_user_id, personal_runtime_id)
    returning id into export_id;
  end if;

  insert into public.audit_events (
    organization_id, subject_user_id, actor_type, actor_id,
    event_type, object_type, object_id, metadata
  ) values (
    membership.organization_id, current_user_id, 'user', current_user_id::text,
    'personal_workspace.export.requested', 'personal_export',
    export_id::text, jsonb_build_object('runtime_id', personal_runtime_id)
  );

  return export_id;
end;
$$;

revoke all on function public.request_personal_export() from public, anon;
grant execute on function public.request_personal_export() to authenticated;
