-- Fix a cross-user task leak in the agent-share grantee read policy.
--
-- 20260809120000 opened mirrored task rows to a grantee by matching the task's
-- `assignee` against `agent_versions.manifest->>'slug'` for any shared
-- definition in the same organization. But the manifest slug is NOT
-- runtime-scoped: two employees who both build an agent from the same template
-- (e.g. "Librarian") each get a definition whose manifest slug is `librarian`,
-- and every card those agents produce is assigned to the bare profile name
-- `librarian`. Sharing ONE of them therefore matched the OTHER owner's cards
-- too — the policy never constrained the match to the runtime that actually
-- produced the row.
--
-- The authoritative, runtime-scoped link already exists: `agent_installations`
-- ties (agent_definition_id, runtime_id, profile) together, and the mirror's
-- (runtime_id, assignee) equals exactly that installation's (runtime_id,
-- profile) — the worker stamps `assignee = profile` and the registrar enforces
-- `profile = slug` per runtime. Rescope the check through the installation so a
-- grant only ever exposes cards from the shared agent's own runtime + profile.
--
-- Fail-closed note: an agent built before the profile-per-agent model has a
-- null `agent_installations.profile`; such a card no longer matches and stays
-- private to the owner. That is the correct trade for a security fix — better
-- to under-share a legacy agent than to leak an unshared one.

create or replace function private.can_view_agent_tasks_for_assignee(
  target_organization_id uuid,
  target_runtime_id uuid,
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
    from public.agent_installations as installation
    join public.agent_definitions as definition
      on definition.id = installation.agent_definition_id
    join public.agent_share_grants as share
      on share.agent_definition_id = definition.id
    where definition.organization_id = target_organization_id
      and installation.runtime_id = target_runtime_id
      and installation.profile is not null
      and lower(installation.profile) = lower(target_assignee)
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

revoke all on function private.can_view_agent_tasks_for_assignee(uuid, uuid, text) from public, anon;
grant execute on function private.can_view_agent_tasks_for_assignee(uuid, uuid, text) to authenticated;

-- Repoint the policy at the runtime-scoped check.
drop policy if exists "grantees read tasks shared with them" on public.runtime_agent_tasks;

create policy "grantees read tasks shared with them"
on public.runtime_agent_tasks
for select to authenticated
using (
  (select private.is_org_member(organization_id))
  and (select private.can_view_agent_tasks_for_assignee(organization_id, runtime_id, assignee))
);

-- Retire the slug-only helper so it cannot be reused as a footgun.
drop function if exists private.can_view_agent_tasks_for_slug(uuid, text);
