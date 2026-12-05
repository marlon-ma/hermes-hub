begin;

-- A Company runtime belongs to the organization. Personal runtimes remain
-- employee-owned so their lifecycle and privacy boundary follow auth.users.
do $$
begin
  if exists (
    select 1
    from public.organization_runtime_instances as shared
    join public.runtime_instances as runtime on runtime.id = shared.runtime_id
    where shared.workspace_mode <> 'company'
      or runtime.workspace_mode <> 'company'
      or runtime.organization_id <> shared.organization_id
  ) then
    raise check_violation using message = 'Invalid organization runtime mapping.';
  end if;

  if exists (
    select 1
    from public.runtime_instances as runtime
    where runtime.workspace_mode = 'company'
      and not exists (
        select 1
        from public.organization_runtime_instances as shared
        where shared.organization_id = runtime.organization_id
          and shared.workspace_mode = 'company'
          and shared.runtime_id = runtime.id
      )
  ) then
    raise check_violation using message = 'Every Company runtime must be organization-owned before cutover.';
  end if;
end;
$$;

alter table public.runtime_instances
  alter column user_id drop not null;

update public.runtime_instances as runtime
set
  user_id = null,
  updated_at = now()
from public.organization_runtime_instances as shared
where shared.runtime_id = runtime.id
  and shared.organization_id = runtime.organization_id
  and shared.workspace_mode = 'company'
  and runtime.workspace_mode = 'company';

alter table public.runtime_instances
  drop constraint if exists runtime_instances_organization_id_user_id_workspace_mode_key;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.runtime_instances'::regclass
      and conname = 'runtime_instances_owner_scope_check'
  ) then
    alter table public.runtime_instances
      add constraint runtime_instances_owner_scope_check
      check (
        (workspace_mode = 'company' and user_id is null)
        or
        (workspace_mode = 'personal' and user_id is not null)
      );
  end if;
end;
$$;

create unique index if not exists runtime_instances_one_company_per_organization_idx
  on public.runtime_instances (organization_id)
  where workspace_mode = 'company';

create unique index if not exists runtime_instances_one_personal_per_employee_idx
  on public.runtime_instances (organization_id, user_id)
  where workspace_mode = 'personal';

create or replace function private.can_access_runtime(
  target_runtime_id uuid,
  target_organization_id uuid,
  target_user_id uuid,
  target_workspace_mode text
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.runtime_workspace_access as access
    join public.runtime_instances as runtime on runtime.id = access.runtime_id
    where access.organization_id = target_organization_id
      and access.user_id = target_user_id
      and access.workspace_mode = target_workspace_mode
      and access.runtime_id = target_runtime_id
      and access.enabled
      and runtime.organization_id = target_organization_id
      and runtime.workspace_mode = target_workspace_mode
      and runtime.status = 'ready'
      and (
        target_workspace_mode = 'company'
        or runtime.user_id = target_user_id
      )
  );
$$;

revoke all on function private.can_access_runtime(uuid, uuid, uuid, text)
  from public, anon;
grant execute on function private.can_access_runtime(uuid, uuid, uuid, text)
  to authenticated;

drop policy if exists "users view their runtime instances"
  on public.runtime_instances;
drop policy if exists "members view authorized runtime instances"
  on public.runtime_instances;

create policy "members view authorized runtime instances"
on public.runtime_instances
for select to authenticated
using (
  (select private.is_org_member(organization_id))
  and (
    (
      workspace_mode = 'personal'
      and user_id = (select auth.uid())
    )
    or
    (
      workspace_mode = 'company'
      and (select private.can_access_runtime(
        id,
        organization_id,
        (select auth.uid()),
        workspace_mode
      ))
    )
  )
);

-- UPDATE requires SELECT under RLS. Keep provisioning workers able to read
-- only the runtime instances explicitly assigned to them.
drop policy if exists "workers view assigned runtime instances"
  on public.runtime_instances;

create policy "workers view assigned runtime instances"
on public.runtime_instances
for select to authenticated
using ((select private.runtime_worker_serves_runtime(id)));

-- Publishing to Company learning is authorized through the employee's exact
-- workspace access, not through runtime ownership. This supports both an
-- organization-owned Company runtime and employee-owned Personal runtimes.
drop policy if exists "employees submit learning candidates"
  on public.company_learning_candidates;

create policy "employees submit learning candidates"
on public.company_learning_candidates
for insert to authenticated
with check (
  submitted_by = (select auth.uid())
  and status = 'submitted'
  and (select private.is_org_member(organization_id))
  and (select private.can_access_runtime(
    source_runtime_id,
    organization_id,
    (select auth.uid()),
    source_workspace_mode
  ))
);

commit;
