-- Grantee experience: the pieces the shared-agent page needs.
--
-- 1. share_agent_definition_with_expiry — the existing share RPC plus an
--    optional expires_at. A new name rather than an overload so PostgREST
--    dispatch stays unambiguous; the old 5-argument function keeps working.
-- 2. shared_agent_task_stats — an AGGREGATE-ONLY task summary a grantee with
--    activity/outputs visibility may read. Task titles can carry private
--    context, and runtime_agent_tasks RLS keys on runtime visibility (the
--    owner's runtime, which a grantee can never see), so the only safe path
--    is a definer RPC that returns counts and nothing else.

create or replace function private.share_agent_definition_with_expiry(
  target_definition_id uuid,
  target_email text,
  target_share_all boolean,
  target_role text,
  target_office_visibility text,
  target_expires_at timestamptz
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := (select auth.uid());
  definition_organization_id uuid;
  recipient_user_id uuid;
  grant_id uuid;
begin
  if current_user_id is null or not (select private.can_manage_agent_definition(target_definition_id)) then
    raise insufficient_privilege using message = 'You cannot manage sharing for this Agent.';
  end if;
  if target_role not in ('viewer', 'runner', 'collaborator', 'manager')
    or target_office_visibility not in ('presence', 'summary', 'activity', 'outputs') then
    raise check_violation using message = 'Choose a valid role and visibility level.';
  end if;
  if target_expires_at is not null and target_expires_at <= now() then
    raise check_violation using message = 'Access expiry must be in the future.';
  end if;

  select definition.organization_id into definition_organization_id
  from public.agent_definitions as definition
  where definition.id = target_definition_id;

  if target_share_all then
    update public.agent_share_grants
    set role = target_role,
        office_visibility = target_office_visibility,
        expires_at = target_expires_at,
        revoked_at = null
    where agent_definition_id = target_definition_id
      and grantee_type = 'organization'
      and grantee_organization_id = definition_organization_id
      and revoked_at is null
    returning id into grant_id;
    if grant_id is null then
      insert into public.agent_share_grants (
        organization_id, agent_definition_id, granted_by_user_id, grantee_type,
        grantee_label, grantee_organization_id, role, office_visibility, expires_at
      ) values (
        definition_organization_id, target_definition_id, current_user_id, 'organization',
        'Everyone at Hawala', definition_organization_id, target_role, target_office_visibility,
        target_expires_at
      ) returning id into grant_id;
    end if;
    return grant_id;
  end if;

  select member.user_id into recipient_user_id
  from public.memberships as member
  join auth.users as account on account.id = member.user_id
  where member.organization_id = definition_organization_id
    and member.status = 'active'
    and lower(account.email) = lower(trim(target_email))
  limit 1;
  if recipient_user_id is null then
    raise invalid_parameter_value using message = 'No active Hawala employee matches that email.';
  end if;

  update public.agent_share_grants
  set role = target_role,
      office_visibility = target_office_visibility,
      expires_at = target_expires_at,
      grantee_label = lower(trim(target_email)),
      revoked_at = null
  where agent_definition_id = target_definition_id
    and grantee_type = 'user'
    and grantee_user_id = recipient_user_id
    and revoked_at is null
  returning id into grant_id;
  if grant_id is null then
    insert into public.agent_share_grants (
      organization_id, agent_definition_id, granted_by_user_id, grantee_type,
      grantee_label, grantee_user_id, role, office_visibility, expires_at
    ) values (
      definition_organization_id, target_definition_id, current_user_id, 'user',
      lower(trim(target_email)), recipient_user_id, target_role, target_office_visibility,
      target_expires_at
    ) returning id into grant_id;
  end if;
  return grant_id;
end;
$$;

create or replace function public.share_agent_definition_with_expiry(
  target_definition_id uuid,
  target_email text,
  target_share_all boolean,
  target_role text,
  target_office_visibility text,
  target_expires_at timestamptz
)
returns uuid
language sql
security invoker
set search_path = ''
as $$
  select private.share_agent_definition_with_expiry(
    target_definition_id, target_email, target_share_all, target_role,
    target_office_visibility, target_expires_at
  );
$$;

revoke all on function private.share_agent_definition_with_expiry(uuid, text, boolean, text, text, timestamptz) from public, anon;
grant execute on function private.share_agent_definition_with_expiry(uuid, text, boolean, text, text, timestamptz) to authenticated;
revoke all on function public.share_agent_definition_with_expiry(uuid, text, boolean, text, text, timestamptz) from public, anon;
grant execute on function public.share_agent_definition_with_expiry(uuid, text, boolean, text, text, timestamptz) to authenticated;

-- Aggregate task stats for a shared agent. Counts only — no titles, no errors,
-- no session ids. Gated on definition visibility PLUS an activity/outputs
-- office_visibility grant (owners always pass).
create or replace function public.shared_agent_task_stats(target_definition_id uuid)
returns table (
  total_recent integer,
  done_recent integer,
  running_now integer,
  blocked_now integer
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := (select auth.uid());
  owner_id uuid;
  definition_org uuid;
  agent_slug text;
  allowed boolean;
begin
  if current_user_id is null or not (select private.can_view_agent_definition(target_definition_id)) then
    raise insufficient_privilege using message = 'You cannot view this Agent.';
  end if;

  select definition.owner_user_id, definition.organization_id
    into owner_id, definition_org
  from public.agent_definitions as definition
  where definition.id = target_definition_id;

  allowed := owner_id = current_user_id or exists (
    select 1
    from public.agent_share_grants as share
    where share.agent_definition_id = target_definition_id
      and share.revoked_at is null
      and (share.expires_at is null or share.expires_at > now())
      and share.office_visibility in ('activity', 'outputs')
      and (
        share.grantee_user_id = current_user_id
        or (
          share.grantee_organization_id = definition_org
          and (select private.is_org_member(definition_org))
        )
      )
  );
  if not allowed then
    raise insufficient_privilege using message = 'This share does not include activity visibility.';
  end if;

  -- Kanban assigns work by the manifest slug of the version that runs.
  select version.manifest->>'slug' into agent_slug
  from public.agent_versions as version
  where version.agent_definition_id = target_definition_id
    and version.review_status = 'published'
    and version.manifest->>'slug' is not null
  order by version.created_at desc
  limit 1;

  if agent_slug is null or owner_id is null then
    return query select 0, 0, 0, 0;
    return;
  end if;

  return query
  select
    count(*) filter (
      where task.task_created_at > now() - interval '7 days' and task.status <> 'archived'
    )::integer,
    count(*) filter (
      where task.status = 'done' and task.completed_at > now() - interval '7 days'
    )::integer,
    count(*) filter (where task.status = 'running')::integer,
    count(*) filter (where task.status = 'blocked')::integer
  from public.runtime_agent_tasks as task
  join public.runtime_instances as runtime on runtime.id = task.runtime_id
  where runtime.user_id = owner_id
    and runtime.organization_id = definition_org
    and runtime.workspace_mode = 'personal'
    and lower(task.assignee) = lower(agent_slug);
end;
$$;

revoke all on function public.shared_agent_task_stats(uuid) from public, anon;
grant execute on function public.shared_agent_task_stats(uuid) to authenticated;
