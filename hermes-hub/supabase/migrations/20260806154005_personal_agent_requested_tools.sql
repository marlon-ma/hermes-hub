-- My Saad onboarding gained a second step where the user picks which personal
-- tools they want. Record that choice on the setup row so the post-provisioning
-- flow knows what to walk them through authorizing. Nothing here grants access
-- to a provider; the personal connection broker still performs every OAuth.
--
-- setup_personal_agent gains a fifth parameter. It is dropped and recreated
-- rather than overloaded — a second signature with the same argument names
-- makes PostgREST resolution ambiguous (see 20260806084000).

alter table public.personal_agent_setups
  add column if not exists requested_tools text[] not null default '{}';

alter table public.personal_agent_setups
  drop constraint if exists personal_agent_setups_requested_tools_check;
alter table public.personal_agent_setups
  add constraint personal_agent_setups_requested_tools_check check (
    requested_tools <@ array['calendar', 'drive', 'gmail', 'slack']::text[]
    and coalesce(array_length(requested_tools, 1), 0) <= 4
  );

grant select (requested_tools) on public.personal_agent_setups to authenticated;

drop function if exists public.setup_personal_agent(uuid, text, text, text);
drop function if exists private.setup_personal_agent(uuid, text, text, text);

create or replace function private.setup_personal_agent(
  target_organization_id uuid,
  target_name text,
  target_purpose text,
  target_start_mode text,
  target_tools text[] default '{}'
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
  normalized_tools text[];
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

  select coalesce(array_agg(distinct tool order by tool), '{}')
  into normalized_tools
  from unnest(coalesce(target_tools, '{}')) as tool
  where tool in ('calendar', 'drive', 'gmail', 'slack');

  select access.runtime_id into existing_runtime_id
  from public.runtime_workspace_access as access
  where access.organization_id = target_organization_id
    and access.user_id = current_user_id
    and access.workspace_mode = 'personal'
    and access.enabled;

  if existing_runtime_id is not null then
    insert into public.personal_agent_setups (
      organization_id, user_id, runtime_id, display_name, purpose, start_mode,
      inherits_company_knowledge, inherits_company_skills, requested_tools, status
    ) values (
      target_organization_id, current_user_id, existing_runtime_id, trim(target_name),
      trim(target_purpose), target_start_mode, target_start_mode = 'hawala',
      target_start_mode = 'hawala', normalized_tools,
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
      requested_tools = excluded.requested_tools,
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
    inherits_company_knowledge, inherits_company_skills, requested_tools, status
  ) values (
    target_organization_id, current_user_id, personal_runtime_id, trim(target_name),
    trim(target_purpose), target_start_mode, target_start_mode = 'hawala',
    target_start_mode = 'hawala', normalized_tools, 'provisioning'
  );

  return personal_runtime_id;
end;
$$;

revoke all on function private.setup_personal_agent(uuid, text, text, text, text[])
  from public, anon;
grant execute on function private.setup_personal_agent(uuid, text, text, text, text[])
  to authenticated;

create or replace function public.setup_personal_agent(
  target_organization_id uuid,
  target_name text,
  target_purpose text,
  target_start_mode text,
  target_tools text[] default '{}'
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
    target_start_mode,
    target_tools
  );
$$;

revoke all on function public.setup_personal_agent(uuid, text, text, text, text[])
  from public, anon;
grant execute on function public.setup_personal_agent(uuid, text, text, text, text[])
  to authenticated;
