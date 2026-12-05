-- Retained provenance only: no task content, schedule definition, or run state.
-- Evidence: docs/research/2026-09-09-hermes-native-integration.md.
create table public.agent_cron_provenance (
  installation_id uuid not null references public.agent_installations(id) on delete cascade,
  runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  owner_user_id uuid not null references auth.users(id) on delete cascade,
  profile text not null check (profile ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$'),
  job_id text not null check (job_id ~ '^[0-9a-f]{6,64}$'),
  job_name text check (char_length(job_name) <= 200),
  skill text check (char_length(skill) <= 100),
  evidence text not null,
  created_at timestamptz not null default now(),
  primary key (installation_id, runtime_id, profile, job_id)
);

create or replace function private.can_read_agent_cron_provenance(
  target_installation uuid, target_runtime uuid, target_organization uuid, target_owner uuid
) returns boolean language sql stable security definer set search_path = '' as $$
  select target_owner = (select auth.uid()) and exists (
    select 1 from public.agent_installations as installation
    join public.runtime_instances as runtime on runtime.id = installation.runtime_id
    join public.runtime_workspace_access as access on access.runtime_id = runtime.id
      and access.organization_id = runtime.organization_id and access.user_id = runtime.user_id
    where installation.id = target_installation
      and installation.runtime_id = target_runtime
      and installation.organization_id = target_organization
      and installation.owner_user_id = target_owner
      and installation.status = 'active'
      and runtime.organization_id = target_organization
      and runtime.user_id = target_owner and runtime.workspace_mode = 'personal'
      and access.enabled and access.workspace_mode = 'personal'
      and private.can_view_agent_definition(installation.agent_definition_id)
  );
$$;
revoke all on function private.can_read_agent_cron_provenance(uuid,uuid,uuid,uuid) from public, anon;
grant execute on function private.can_read_agent_cron_provenance(uuid,uuid,uuid,uuid) to authenticated;
alter table public.agent_cron_provenance enable row level security;
create policy "owners read verified cron provenance" on public.agent_cron_provenance
for select to authenticated using (
  private.can_read_agent_cron_provenance(installation_id, runtime_id, organization_id, owner_user_id)
);
revoke all on public.agent_cron_provenance from public, anon, authenticated;
grant select on public.agent_cron_provenance to authenticated;

-- This exact job ran in default, loading researcher as a skill. A copied or
-- similarly named Agent in another runtime receives no binding. Native job
-- deletion does not remove this row, so retained artifacts remain readable.
insert into public.agent_cron_provenance
  (installation_id,runtime_id,organization_id,owner_user_id,profile,job_id,job_name,skill,evidence)
select installation.id, runtime.id, runtime.organization_id, runtime.user_id,
  'default', '3f884974d129', 'AI research', 'researcher',
  '2026-09-09 fixed-runtime read-only verification; default cron store; researcher skill'
from public.agent_installations as installation
join public.runtime_instances as runtime on runtime.id = installation.runtime_id
where runtime.id = '5ca1ab1e-0000-4000-8000-000000000658'::uuid
  and installation.agent_definition_id = '5ca1ab1e-0000-4000-8000-0000000006eb'::uuid
  and installation.owner_user_id = runtime.user_id
  and installation.organization_id = runtime.organization_id
  and runtime.workspace_mode = 'personal'
  and installation.status = 'active'
on conflict do nothing;
