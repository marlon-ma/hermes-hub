-- Agent share scope: a grant now says WHAT it opens (tasks, chat, or both),
-- not just who holds it and how much office detail they may see.
--
-- Phase 1 ships the tasks half: a grantee with scope 'tasks' (or 'both') can
-- read the mirrored kanban rows whose assignee matches this agent's published
-- manifest slug. Chat remains the shared_projects path; the scope column is
-- the seam phase 2 plugs into.
--
-- Sensitive-content record: sharing runs the same redactContent() scan as
-- conversation sharing. The grant stores what the scan found so a reviewer
-- can see what the owner knowingly handed over.

alter table public.agent_share_grants
  add column scope text not null default 'tasks'
    check (scope in ('tasks', 'chat', 'both')),
  add column sensitive_data_detected boolean not null default false,
  add column redaction_summary jsonb not null default '{}'::jsonb
    check (jsonb_typeof(redaction_summary) = 'object');

-- ---------------------------------------------------------------------------
-- Share RPC v2: same shape as before, plus scope and the redaction record.
-- The old 6-argument function is replaced (its only caller is the share API,
-- which is updated in the same release).
-- ---------------------------------------------------------------------------

create or replace function private.share_agent_definition_with_expiry(
  target_definition_id uuid,
  target_email text,
  target_share_all boolean,
  target_role text,
  target_office_visibility text,
  target_expires_at timestamptz,
  target_scope text,
  target_sensitive_detected boolean,
  target_redaction_summary jsonb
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
    or target_office_visibility not in ('presence', 'summary', 'activity', 'outputs')
    or target_scope not in ('tasks', 'chat', 'both') then
    raise check_violation using message = 'Choose a valid role, visibility level, and share scope.';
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
        scope = target_scope,
        sensitive_data_detected = target_sensitive_detected,
        redaction_summary = target_redaction_summary,
        revoked_at = null
    where agent_definition_id = target_definition_id
      and grantee_type = 'organization'
      and grantee_organization_id = definition_organization_id
      and revoked_at is null
    returning id into grant_id;
    if grant_id is null then
      insert into public.agent_share_grants (
        organization_id, agent_definition_id, granted_by_user_id, grantee_type,
        grantee_label, grantee_organization_id, role, office_visibility, expires_at,
        scope, sensitive_data_detected, redaction_summary
      ) values (
        definition_organization_id, target_definition_id, current_user_id, 'organization',
        'Everyone at Hawala', definition_organization_id, target_role, target_office_visibility,
        target_expires_at, target_scope, target_sensitive_detected, target_redaction_summary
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
      scope = target_scope,
      sensitive_data_detected = target_sensitive_detected,
      redaction_summary = target_redaction_summary,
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
      grantee_label, grantee_user_id, role, office_visibility, expires_at,
      scope, sensitive_data_detected, redaction_summary
    ) values (
      definition_organization_id, target_definition_id, current_user_id, 'user',
      lower(trim(target_email)), recipient_user_id, target_role, target_office_visibility,
      target_expires_at, target_scope, target_sensitive_detected, target_redaction_summary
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
  target_expires_at timestamptz,
  target_scope text,
  target_sensitive_detected boolean,
  target_redaction_summary jsonb
)
returns uuid
language sql
security invoker
set search_path = ''
as $$
  select private.share_agent_definition_with_expiry(
    target_definition_id, target_email, target_share_all, target_role,
    target_office_visibility, target_expires_at, target_scope,
    target_sensitive_detected, target_redaction_summary
  );
$$;

revoke all on function private.share_agent_definition_with_expiry(uuid, text, boolean, text, text, timestamptz, text, boolean, jsonb) from public, anon;
grant execute on function private.share_agent_definition_with_expiry(uuid, text, boolean, text, text, timestamptz, text, boolean, jsonb) to authenticated;
revoke all on function public.share_agent_definition_with_expiry(uuid, text, boolean, text, text, timestamptz, text, boolean, jsonb) from public, anon;
grant execute on function public.share_agent_definition_with_expiry(uuid, text, boolean, text, text, timestamptz, text, boolean, jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- Grantee task reads.
--
-- runtime_agent_tasks RLS currently keys on runtime visibility (owner only).
-- A grantee can never see the owner's runtime, so the shared-agent page could
-- show aggregate stats but never the actual cards. This policy opens the
-- mirrored rows whose assignee is a slug the caller holds a tasks-scoped
-- grant for. Titles/results still come from the mirror, not the container.
-- ---------------------------------------------------------------------------

create or replace function private.can_view_agent_tasks_for_slug(
  target_organization_id uuid,
  target_assignee text
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.agent_definitions as definition
    join public.agent_versions as version
      on version.agent_definition_id = definition.id
      and version.review_status = 'published'
      and version.manifest->>'slug' is not null
    join public.agent_share_grants as share
      on share.agent_definition_id = definition.id
    where definition.organization_id = target_organization_id
      and lower(version.manifest->>'slug') = lower(target_assignee)
      and share.revoked_at is null
      and (share.expires_at is null or share.expires_at > now())
      and share.scope in ('tasks', 'both')
      and (
        share.grantee_user_id = (select auth.uid())
        or (
          share.grantee_organization_id = definition.organization_id
          and (select private.is_org_member(definition.organization_id))
        )
      )
  );
$$;

revoke all on function private.can_view_agent_tasks_for_slug(uuid, text) from public, anon;
grant execute on function private.can_view_agent_tasks_for_slug(uuid, text) to authenticated;

create policy "grantees read tasks shared with them"
on public.runtime_agent_tasks
for select to authenticated
using (
  (select private.is_org_member(organization_id))
  and (select private.can_view_agent_tasks_for_slug(organization_id, assignee))
);
