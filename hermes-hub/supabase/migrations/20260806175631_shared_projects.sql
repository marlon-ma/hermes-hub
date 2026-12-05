-- Reworks 20260806174205 into the model settled in docs/shared-projects.md.
-- That migration's tables shipped empty and unreferenced, so this drops and
-- rebuilds them rather than layering patches on a shape we no longer want. The
-- earlier file stays untouched — append-only applies to files, not to schemas.
--
-- What changed, and why:
--   * "conversation" -> "project". A shared thread has members and a life of its
--     own; naming it after the private thread it came from misleads.
--   * Grants gained grantee_type user|organization. Whole-company sharing was
--     always in the plan and agent_share_grants already models it this way;
--     conversations should not invent a second vocabulary for the same idea.
--   * Detection fields. redactContent() already exists for company learning;
--     running it on share too means the sharer is told what is in their own
--     transcript before they hand it over. A warning, not a gate.
--   * author_user_id on messages, for phase-2 replies.
--
-- Delivery is computed at read time, not stored: a named share targets the
-- recipient's My Saad list, and a recipient without a My Saad simply does not
-- query it yet. The grant sits there and becomes visible the moment they finish
-- setup. No queue, no background job, no state to get stuck.

-- Tables first: their RLS policies depend on can_view_shared_conversation, so
-- dropping the function ahead of them fails on 2BP01.
drop table if exists public.shared_conversation_messages;
drop table if exists public.shared_conversation_grants;
drop table if exists public.shared_conversations;
drop function if exists public.share_conversation(uuid, text, text, text, jsonb, text);
drop function if exists private.share_conversation(uuid, text, text, text, jsonb, text);
drop function if exists public.revoke_conversation_share(uuid);
drop function if exists private.revoke_conversation_share(uuid);
drop function if exists public.delete_shared_conversation(uuid);
drop function if exists private.delete_shared_conversation(uuid);
drop function if exists private.can_view_shared_conversation(uuid);

create table public.shared_projects (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  owner_user_id uuid not null references auth.users(id) on delete cascade,
  -- Opaque label for the owner's own "already shared" indicator. Never an
  -- address anyone can follow back into a runtime.
  source_conversation_id text not null check (length(source_conversation_id) between 1 and 80),
  source_workspace_mode text not null check (source_workspace_mode in ('company', 'personal')),
  title text not null check (length(title) between 1 and 200),
  message_count integer not null default 0 check (message_count >= 0),
  -- Result of redactContent() at share time. Recorded whether or not the owner
  -- chose to apply it, so a reviewer can see what was in the original.
  sensitive_data_detected boolean not null default false,
  redaction_summary jsonb not null default '{}'::jsonb,
  redaction_applied boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (owner_user_id, source_conversation_id)
);

create table public.shared_project_messages (
  shared_project_id uuid not null references public.shared_projects(id) on delete cascade,
  position integer not null check (position >= 0),
  role text not null check (role in ('assistant', 'user')),
  -- Phase 2: which member wrote this turn. Null means the project owner, which
  -- is every message in a phase-1 snapshot.
  author_user_id uuid references auth.users(id) on delete set null,
  content text not null check (length(content) <= 100000),
  primary key (shared_project_id, position)
);

create table public.shared_project_grants (
  id uuid primary key default gen_random_uuid(),
  shared_project_id uuid not null references public.shared_projects(id) on delete cascade,
  grantee_type text not null check (grantee_type in ('user', 'organization')),
  grantee_user_id uuid references auth.users(id) on delete cascade,
  grantee_organization_id uuid references public.organizations(id) on delete cascade,
  grantee_label text not null check (length(grantee_label) between 1 and 320),
  granted_by_user_id uuid not null references auth.users(id) on delete cascade,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  constraint shared_project_grants_target_matches_type check (
    (grantee_type = 'user'
      and grantee_user_id is not null and grantee_organization_id is null)
    or (grantee_type = 'organization'
      and grantee_organization_id is not null and grantee_user_id is null)
  )
);

create unique index shared_project_grants_user_uniq
  on public.shared_project_grants (shared_project_id, grantee_user_id)
  where revoked_at is null and grantee_type = 'user';
create unique index shared_project_grants_org_uniq
  on public.shared_project_grants (shared_project_id, grantee_organization_id)
  where revoked_at is null and grantee_type = 'organization';
create index shared_projects_owner_idx
  on public.shared_projects (owner_user_id, updated_at desc);
create index shared_project_grants_grantee_idx
  on public.shared_project_grants (grantee_user_id)
  where revoked_at is null and grantee_type = 'user';

create or replace function private.can_view_shared_project(target_project_id uuid)
returns boolean
language sql
security definer
stable
set search_path = ''
as $$
  select exists (
    select 1
    from public.shared_projects as project
    where project.id = target_project_id
      and (
        project.owner_user_id = (select auth.uid())
        or exists (
          select 1
          from public.shared_project_grants as grant_row
          where grant_row.shared_project_id = project.id
            and grant_row.revoked_at is null
            and (
              (grant_row.grantee_type = 'user'
                and grant_row.grantee_user_id = (select auth.uid()))
              or (grant_row.grantee_type = 'organization'
                and (select private.is_org_member(grant_row.grantee_organization_id)))
            )
        )
      )
  );
$$;

alter table public.shared_projects enable row level security;
alter table public.shared_project_messages enable row level security;
alter table public.shared_project_grants enable row level security;

create policy "owner and recipients view a shared project"
on public.shared_projects
for select to authenticated
using ((select private.can_view_shared_project(id)));

create policy "owner and recipients view shared project messages"
on public.shared_project_messages
for select to authenticated
using ((select private.can_view_shared_project(shared_project_id)));

create policy "owner sees every grant, recipients see their own"
on public.shared_project_grants
for select to authenticated
using (
  (grantee_type = 'user' and grantee_user_id = (select auth.uid()))
  or (grantee_type = 'organization'
    and (select private.is_org_member(grantee_organization_id)))
  or exists (
    select 1 from public.shared_projects as project
    where project.id = shared_project_id
      and project.owner_user_id = (select auth.uid())
  )
);

revoke all on public.shared_projects from public, anon, authenticated;
revoke all on public.shared_project_messages from public, anon, authenticated;
revoke all on public.shared_project_grants from public, anon, authenticated;

grant select (
  id, organization_id, owner_user_id, source_conversation_id,
  source_workspace_mode, title, message_count, sensitive_data_detected,
  redaction_summary, redaction_applied, created_at, updated_at
) on public.shared_projects to authenticated;
grant select (
  shared_project_id, position, role, author_user_id, content
) on public.shared_project_messages to authenticated;
grant select (
  id, shared_project_id, grantee_type, grantee_user_id, grantee_organization_id,
  grantee_label, granted_by_user_id, revoked_at, created_at
) on public.shared_project_grants to authenticated;

create or replace function private.share_project(
  target_organization_id uuid,
  target_conversation_id text,
  target_workspace_mode text,
  target_title text,
  target_messages jsonb,
  target_email text,
  target_share_all boolean,
  target_sensitive_detected boolean,
  target_redaction_summary jsonb,
  target_redaction_applied boolean
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := (select auth.uid());
  recipient_user_id uuid;
  project_id uuid;
  total integer;
begin
  if current_user_id is null then
    raise insufficient_privilege using message = 'Authentication is required.';
  end if;
  if not (select private.is_org_member(target_organization_id)) then
    raise insufficient_privilege using message = 'Active Hawala membership is required.';
  end if;
  if target_workspace_mode not in ('company', 'personal') then
    raise check_violation using message = 'Choose a valid workspace.';
  end if;
  if length(trim(target_conversation_id)) not between 1 and 80
    or length(trim(target_title)) not between 1 and 200 then
    raise check_violation using message = 'Invalid conversation.';
  end if;
  if jsonb_typeof(target_messages) <> 'array' then
    raise check_violation using message = 'Invalid conversation content.';
  end if;

  if not target_share_all then
    select member.user_id into recipient_user_id
    from public.memberships as member
    join auth.users as account on account.id = member.user_id
    where member.organization_id = target_organization_id
      and member.status = 'active'
      and lower(account.email) = lower(trim(target_email))
    limit 1;
    if recipient_user_id is null then
      raise invalid_parameter_value using message = 'No active Hawala employee matches that email.';
    end if;
    if recipient_user_id = current_user_id then
      raise invalid_parameter_value using message = 'That conversation is already yours.';
    end if;
  end if;

  insert into public.shared_projects (
    organization_id, owner_user_id, source_conversation_id, source_workspace_mode,
    title, message_count, sensitive_data_detected, redaction_summary, redaction_applied
  ) values (
    target_organization_id, current_user_id, trim(target_conversation_id),
    target_workspace_mode, trim(target_title), 0,
    coalesce(target_sensitive_detected, false),
    coalesce(target_redaction_summary, '{}'::jsonb),
    coalesce(target_redaction_applied, false)
  )
  on conflict (owner_user_id, source_conversation_id) do update set
    title = excluded.title,
    sensitive_data_detected = excluded.sensitive_data_detected,
    redaction_summary = excluded.redaction_summary,
    redaction_applied = excluded.redaction_applied,
    updated_at = now()
  returning id into project_id;

  -- Re-sharing refreshes the snapshot wholesale, so a shared thread never shows
  -- a mix of two points in time.
  delete from public.shared_project_messages where shared_project_id = project_id;

  insert into public.shared_project_messages (
    shared_project_id, position, role, author_user_id, content
  )
  select
    project_id,
    (entry.ordinality - 1)::integer,
    case when entry.value ->> 'role' = 'assistant' then 'assistant' else 'user' end,
    case when entry.value ->> 'role' = 'assistant' then null else current_user_id end,
    left(coalesce(entry.value ->> 'content', ''), 100000)
  from jsonb_array_elements(target_messages) with ordinality as entry(value, ordinality);

  select count(*) into total
  from public.shared_project_messages where shared_project_id = project_id;
  update public.shared_projects
  set message_count = total, updated_at = now()
  where id = project_id;

  if target_share_all then
    insert into public.shared_project_grants (
      shared_project_id, grantee_type, grantee_organization_id,
      grantee_label, granted_by_user_id
    ) values (
      project_id, 'organization', target_organization_id,
      'Everyone at Hawala', current_user_id
    )
    on conflict do nothing;
  else
    insert into public.shared_project_grants (
      shared_project_id, grantee_type, grantee_user_id,
      grantee_label, granted_by_user_id
    ) values (
      project_id, 'user', recipient_user_id,
      lower(trim(target_email)), current_user_id
    )
    on conflict do nothing;
  end if;

  return project_id;
end;
$$;

create or replace function private.revoke_project_share(target_grant_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := (select auth.uid());
  affected integer;
begin
  if current_user_id is null then
    raise insufficient_privilege using message = 'Authentication is required.';
  end if;
  update public.shared_project_grants as grant_row
  set revoked_at = now()
  where grant_row.id = target_grant_id
    and grant_row.revoked_at is null
    and exists (
      select 1 from public.shared_projects as project
      where project.id = grant_row.shared_project_id
        and project.owner_user_id = current_user_id
    );
  get diagnostics affected = row_count;
  if affected = 0 then
    raise insufficient_privilege using message = 'You cannot manage sharing for that project.';
  end if;
  return true;
end;
$$;

create or replace function private.delete_shared_project(target_project_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := (select auth.uid());
  affected integer;
begin
  if current_user_id is null then
    raise insufficient_privilege using message = 'Authentication is required.';
  end if;
  delete from public.shared_projects
  where id = target_project_id and owner_user_id = current_user_id;
  get diagnostics affected = row_count;
  if affected = 0 then
    raise insufficient_privilege using message = 'You cannot manage that shared project.';
  end if;
  return true;
end;
$$;

create or replace function public.share_project(
  target_organization_id uuid,
  target_conversation_id text,
  target_workspace_mode text,
  target_title text,
  target_messages jsonb,
  target_email text,
  target_share_all boolean,
  target_sensitive_detected boolean,
  target_redaction_summary jsonb,
  target_redaction_applied boolean
)
returns uuid
language sql
security invoker
set search_path = ''
as $$
  select private.share_project(
    target_organization_id, target_conversation_id, target_workspace_mode,
    target_title, target_messages, target_email, target_share_all,
    target_sensitive_detected, target_redaction_summary, target_redaction_applied
  );
$$;

create or replace function public.revoke_project_share(target_grant_id uuid)
returns boolean language sql security invoker set search_path = ''
as $$ select private.revoke_project_share(target_grant_id); $$;

create or replace function public.delete_shared_project(target_project_id uuid)
returns boolean language sql security invoker set search_path = ''
as $$ select private.delete_shared_project(target_project_id); $$;

revoke all on function private.can_view_shared_project(uuid) from public, anon;
grant execute on function private.can_view_shared_project(uuid) to authenticated;
revoke all on function private.share_project(uuid, text, text, text, jsonb, text, boolean, boolean, jsonb, boolean) from public, anon;
grant execute on function private.share_project(uuid, text, text, text, jsonb, text, boolean, boolean, jsonb, boolean) to authenticated;
revoke all on function public.share_project(uuid, text, text, text, jsonb, text, boolean, boolean, jsonb, boolean) from public, anon;
grant execute on function public.share_project(uuid, text, text, text, jsonb, text, boolean, boolean, jsonb, boolean) to authenticated;
revoke all on function private.revoke_project_share(uuid) from public, anon;
grant execute on function private.revoke_project_share(uuid) to authenticated;
revoke all on function public.revoke_project_share(uuid) from public, anon;
grant execute on function public.revoke_project_share(uuid) to authenticated;
revoke all on function private.delete_shared_project(uuid) from public, anon;
grant execute on function private.delete_shared_project(uuid) to authenticated;
revoke all on function public.delete_shared_project(uuid) from public, anon;
grant execute on function public.delete_shared_project(uuid) to authenticated;
