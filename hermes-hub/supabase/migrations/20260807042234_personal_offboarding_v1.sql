-- Offboarding v1: "Retire this Saad" — admin flow + worker deprovision queue.
--
-- The product promise is a private container per employee; today a departed
-- employee's live Google tokens keep working inside a running container with
-- no way to stop them. This adds the terminal states, the queue the host
-- worker drains, and the SECURITY DEFINER entry/exit points so neither the
-- Hub nor the worker needs direct write access to memberships,
-- private.allowed_hawala_users, or platform_identities.

-- Terminal states the original enums lacked.
alter table public.memberships drop constraint memberships_status_check;
alter table public.memberships add constraint memberships_status_check
  check (status in ('active', 'suspended', 'offboarding', 'revoked'));

alter table public.runtime_instances drop constraint runtime_instances_status_check;
alter table public.runtime_instances add constraint runtime_instances_status_check
  check (status in ('provisioning', 'warming', 'ready', 'draining', 'stopped', 'unhealthy', 'deleting', 'retired'));

create table public.personal_offboardings (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  runtime_id uuid references public.runtime_instances(id) on delete set null,
  requested_by uuid not null references auth.users(id) on delete restrict,
  status text not null default 'pending'
    check (status in ('pending', 'running', 'failed', 'done')),
  -- step name -> 'done' | 'skipped_<reason>' | 'failed'; lets a retry resume
  -- from the failed step instead of re-running destructive ones.
  steps jsonb not null default '{}'::jsonb check (
    jsonb_typeof(steps) = 'object' and octet_length(steps::text) <= 8192
  ),
  current_step text check (current_step is null or current_step ~ '^[a-z0-9_]{1,80}$'),
  error_code text check (error_code is null or error_code ~ '^[a-z0-9_]{1,80}$'),
  archive_expires_at timestamptz,
  claimed_by uuid references public.runtime_workers(user_id) on delete set null,
  claimed_at timestamptz,
  lease_expires_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, user_id)
);

create index personal_offboardings_worker_queue_idx
  on public.personal_offboardings (status, created_at)
  where status in ('pending', 'running');
create index personal_offboardings_runtime_idx
  on public.personal_offboardings (runtime_id) where runtime_id is not null;
create index personal_offboardings_requested_by_idx
  on public.personal_offboardings (requested_by);
create index personal_offboardings_claimed_by_idx
  on public.personal_offboardings (claimed_by) where claimed_by is not null;

alter table public.personal_offboardings enable row level security;

create policy "company operators view offboardings"
on public.personal_offboardings
for select to authenticated
using ((select private.can_manage_company_brain(organization_id)));

create policy "runtime workers view offboardings"
on public.personal_offboardings
for select to authenticated
using ((select private.runtime_worker_serves_org(organization_id)));

create policy "runtime workers progress offboardings"
on public.personal_offboardings
for update to authenticated
using ((select private.runtime_worker_serves_org(organization_id)))
with check (
  (select private.runtime_worker_serves_org(organization_id))
  -- 'done' is minted only by complete_personal_offboarding (definer).
  and status in ('pending', 'running', 'failed')
);

revoke all on public.personal_offboardings from public, anon, authenticated;
grant select on public.personal_offboardings to authenticated;
grant update (
  status, steps, current_step, error_code, archive_expires_at,
  claimed_by, claimed_at, lease_expires_at, updated_at
) on public.personal_offboardings to authenticated;

-- Admin entry point. Disables sign-in immediately, marks the membership
-- 'offboarding' (requireDashboardIdentity filters on status='active', so every
-- Hub surface locks at once), cancels queued work, and enqueues the worker job.
-- Also the retry path: a 'failed' row is reset to 'pending'.
create or replace function public.request_personal_offboarding(
  target_user_id uuid,
  target_email_confirmation text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  membership record;
  target_email text;
  personal_runtime_id uuid;
  existing record;
  offboarding_id uuid;
  remaining_admins integer;
begin
  select m.organization_id, m.role, m.status into membership
  from public.memberships as m
  where m.user_id = target_user_id
  limit 1;
  if membership is null then
    raise object_not_in_prerequisite_state using message = 'This person has no workspace membership.';
  end if;
  if not (select private.can_manage_company_brain(membership.organization_id)) then
    raise insufficient_privilege using message = 'Company Brain operator access is required.';
  end if;
  if target_user_id = (select auth.uid()) then
    raise insufficient_privilege using message = 'You cannot retire your own workspace.';
  end if;
  if membership.status = 'revoked' then
    raise object_not_in_prerequisite_state using message = 'This workspace is already retired.';
  end if;

  select u.email into target_email from auth.users as u where u.id = target_user_id;
  if target_email is null
    or lower(trim(target_email_confirmation)) <> lower(target_email) then
    raise check_violation using message = 'Type the person''s email exactly to confirm.';
  end if;

  if membership.role in ('admin', 'security_admin') then
    select count(*) into remaining_admins
    from public.memberships as m
    where m.organization_id = membership.organization_id
      and m.user_id <> target_user_id
      and m.status = 'active'
      and m.role in ('admin', 'security_admin');
    if remaining_admins = 0 then
      raise object_not_in_prerequisite_state using message = 'Assign another Company Brain admin first.';
    end if;
  end if;

  select existing_row.id, existing_row.status into existing
  from public.personal_offboardings as existing_row
  where existing_row.organization_id = membership.organization_id
    and existing_row.user_id = target_user_id;
  if existing.status = 'done' then
    raise object_not_in_prerequisite_state using message = 'This workspace is already retired.';
  end if;
  if existing.status in ('pending', 'running') then
    raise object_not_in_prerequisite_state using message = 'This workspace is already being retired.';
  end if;

  -- 1. Sign-in disabled immediately.
  update private.allowed_hawala_users
  set status = 'disabled'
  where lower(email) = lower(target_email);

  update public.memberships
  set status = 'offboarding'
  where user_id = target_user_id
    and organization_id = membership.organization_id
    and status in ('active', 'suspended');

  select r.id into personal_runtime_id
  from public.runtime_instances as r
  where r.user_id = target_user_id
    and r.organization_id = membership.organization_id
    and r.workspace_mode = 'personal';

  -- Cancel queued work; guarded because both tables have transition triggers
  -- and a rejected transition must not sink the offboarding itself.
  begin
    update public.runtime_jobs
    set status = 'cancelled'
    where status = 'queued'
      and runtime_id in (
        select r.id from public.runtime_instances as r
        where r.user_id = target_user_id
          and r.organization_id = membership.organization_id
      );
  exception when others then null;
  end;
  begin
    update public.runtime_provisioning_requests
    set status = 'cancelled', updated_at = now()
    where user_id = target_user_id
      and organization_id = membership.organization_id
      and status = 'pending';
  exception when others then null;
  end;

  if existing.id is not null then
    update public.personal_offboardings
    set status = 'pending', error_code = null, current_step = null,
        requested_by = (select auth.uid()), runtime_id = personal_runtime_id,
        claimed_by = null, claimed_at = null, lease_expires_at = null,
        updated_at = now()
    where id = existing.id
    returning id into offboarding_id;
  else
    insert into public.personal_offboardings (
      organization_id, user_id, runtime_id, requested_by
    ) values (
      membership.organization_id, target_user_id, personal_runtime_id, (select auth.uid())
    ) returning id into offboarding_id;
  end if;

  insert into public.audit_events (
    organization_id, subject_user_id, actor_type, actor_id,
    event_type, object_type, object_id, metadata
  ) values (
    membership.organization_id, target_user_id, 'user', (select auth.uid())::text,
    'personal_workspace.offboarding.requested', 'personal_offboarding',
    offboarding_id::text, jsonb_build_object('runtime_id', personal_runtime_id)
  );

  return offboarding_id;
end;
$$;

revoke all on function public.request_personal_offboarding(uuid, text) from public, anon;
grant execute on function public.request_personal_offboarding(uuid, text) to authenticated;

-- Worker exit point: the sensitive terminal flips in one place. Only a worker
-- serving the organization, and only from 'running'.
create or replace function public.complete_personal_offboarding(
  target_offboarding_id uuid
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  offboarding record;
begin
  select o.id, o.organization_id, o.user_id, o.runtime_id, o.status into offboarding
  from public.personal_offboardings as o
  where o.id = target_offboarding_id;
  if offboarding is null then
    raise object_not_in_prerequisite_state using message = 'Unknown offboarding.';
  end if;
  if not (select private.runtime_worker_serves_org(offboarding.organization_id)) then
    raise insufficient_privilege using message = 'Runtime worker access is required.';
  end if;
  if offboarding.status <> 'running' then
    raise object_not_in_prerequisite_state using message = 'Offboarding is not running.';
  end if;

  update public.memberships
  set status = 'revoked'
  where user_id = offboarding.user_id
    and organization_id = offboarding.organization_id;

  if offboarding.runtime_id is not null then
    update public.runtime_instances
    set status = 'retired', updated_at = now()
    where id = offboarding.runtime_id;
  end if;

  delete from public.platform_identities
  where user_id = offboarding.user_id
    and organization_id = offboarding.organization_id
    and provider = 'slack';

  update public.personal_offboardings
  set status = 'done', completed_at = now(), current_step = null,
      error_code = null, updated_at = now()
  where id = offboarding.id;

  insert into public.audit_events (
    organization_id, subject_user_id, actor_type, actor_id,
    event_type, object_type, object_id, metadata
  ) values (
    offboarding.organization_id, offboarding.user_id, 'system', 'runtime-worker',
    'personal_workspace.offboarding.completed', 'personal_offboarding',
    offboarding.id::text, jsonb_build_object('runtime_id', offboarding.runtime_id)
  );
end;
$$;

revoke all on function public.complete_personal_offboarding(uuid) from public, anon;
grant execute on function public.complete_personal_offboarding(uuid) to authenticated;

-- Operator-facing People list: membership + email + runtime + offboarding in
-- one definer round trip (auth.users is not otherwise readable from the Hub).
create or replace function public.list_company_people(
  target_organization_id uuid
)
returns table (
  user_id uuid,
  email text,
  role text,
  membership_status text,
  runtime_status text,
  runtime_last_seen_at timestamptz,
  offboarding_id uuid,
  offboarding_status text,
  offboarding_current_step text,
  offboarding_error_code text,
  archive_expires_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    m.user_id,
    u.email,
    m.role::text,
    m.status,
    r.status,
    r.last_seen_at,
    o.id,
    o.status,
    o.current_step,
    o.error_code,
    o.archive_expires_at
  from public.memberships as m
  join auth.users as u on u.id = m.user_id
  left join public.runtime_instances as r
    on r.user_id = m.user_id
    and r.organization_id = m.organization_id
    and r.workspace_mode = 'personal'
  left join public.personal_offboardings as o
    on o.user_id = m.user_id
    and o.organization_id = m.organization_id
  where m.organization_id = target_organization_id
    and (select private.can_manage_company_brain(target_organization_id))
  order by (m.status = 'revoked'), lower(u.email);
$$;

revoke all on function public.list_company_people(uuid) from public, anon;
grant execute on function public.list_company_people(uuid) to authenticated;
