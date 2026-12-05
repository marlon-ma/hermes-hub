-- SUPERSEDED by 20260806180505_shared_projects.sql, which drops everything
-- created here and rebuilds it under the model in docs/shared-projects.md.
--
-- Kept because it was applied to the project — the migration history has to
-- record what actually ran, not what we wish had run. It shipped a
-- snapshot-only share (one conversation, copied to named recipients). The
-- rework added whole-company grants, redaction metadata, and author
-- attribution, and renamed the concept from "conversation" to "project".
--
-- A fresh database applies this and then immediately unwinds it. That is
-- wasteful but harmless, and it is cheaper than a history that lies.

create table public.shared_conversations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  owner_user_id uuid not null references auth.users(id) on delete cascade,
  source_conversation_id text not null check (length(source_conversation_id) between 1 and 80),
  source_workspace_mode text not null check (source_workspace_mode in ('company', 'personal')),
  title text not null check (length(title) between 1 and 200),
  message_count integer not null default 0 check (message_count >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (owner_user_id, source_conversation_id)
);

create table public.shared_conversation_messages (
  shared_conversation_id uuid not null references public.shared_conversations(id) on delete cascade,
  position integer not null check (position >= 0),
  role text not null check (role in ('assistant', 'user')),
  content text not null check (length(content) <= 100000),
  primary key (shared_conversation_id, position)
);

create table public.shared_conversation_grants (
  id uuid primary key default gen_random_uuid(),
  shared_conversation_id uuid not null references public.shared_conversations(id) on delete cascade,
  grantee_user_id uuid not null references auth.users(id) on delete cascade,
  grantee_label text not null check (length(grantee_label) between 1 and 320),
  granted_by_user_id uuid not null references auth.users(id) on delete cascade,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create unique index shared_conversation_grants_active_uniq
  on public.shared_conversation_grants (shared_conversation_id, grantee_user_id)
  where revoked_at is null;

create index shared_conversations_owner_idx
  on public.shared_conversations (owner_user_id, updated_at desc);
create index shared_conversation_grants_grantee_idx
  on public.shared_conversation_grants (grantee_user_id)
  where revoked_at is null;

create or replace function private.can_view_shared_conversation(target_share_id uuid)
returns boolean
language sql
security definer
stable
set search_path = ''
as $$
  select exists (
    select 1
    from public.shared_conversations as share
    where share.id = target_share_id
      and (
        share.owner_user_id = (select auth.uid())
        or exists (
          select 1
          from public.shared_conversation_grants as grant_row
          where grant_row.shared_conversation_id = share.id
            and grant_row.grantee_user_id = (select auth.uid())
            and grant_row.revoked_at is null
        )
      )
  );
$$;

alter table public.shared_conversations enable row level security;
alter table public.shared_conversation_messages enable row level security;
alter table public.shared_conversation_grants enable row level security;

create policy "owner and recipients view a shared conversation"
on public.shared_conversations
for select to authenticated
using ((select private.can_view_shared_conversation(id)));

create policy "owner and recipients view shared conversation messages"
on public.shared_conversation_messages
for select to authenticated
using ((select private.can_view_shared_conversation(shared_conversation_id)));

create policy "owner sees every grant, recipients see their own"
on public.shared_conversation_grants
for select to authenticated
using (
  grantee_user_id = (select auth.uid())
  or exists (
    select 1 from public.shared_conversations as share
    where share.id = shared_conversation_id
      and share.owner_user_id = (select auth.uid())
  )
);

revoke all on public.shared_conversations from public, anon, authenticated;
revoke all on public.shared_conversation_messages from public, anon, authenticated;
revoke all on public.shared_conversation_grants from public, anon, authenticated;

grant select (
  id, organization_id, owner_user_id, source_conversation_id,
  source_workspace_mode, title, message_count, created_at, updated_at
) on public.shared_conversations to authenticated;
grant select (
  shared_conversation_id, position, role, content
) on public.shared_conversation_messages to authenticated;
grant select (
  id, shared_conversation_id, grantee_user_id, grantee_label,
  granted_by_user_id, revoked_at, created_at
) on public.shared_conversation_grants to authenticated;

create or replace function private.share_conversation(
  target_organization_id uuid,
  target_conversation_id text,
  target_workspace_mode text,
  target_title text,
  target_messages jsonb,
  target_email text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := (select auth.uid());
  recipient_user_id uuid;
  share_id uuid;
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

  insert into public.shared_conversations (
    organization_id, owner_user_id, source_conversation_id,
    source_workspace_mode, title, message_count
  ) values (
    target_organization_id, current_user_id, trim(target_conversation_id),
    target_workspace_mode, trim(target_title), 0
  )
  on conflict (owner_user_id, source_conversation_id) do update set
    title = excluded.title,
    updated_at = now()
  returning id into share_id;

  delete from public.shared_conversation_messages
  where shared_conversation_id = share_id;

  insert into public.shared_conversation_messages (
    shared_conversation_id, position, role, content
  )
  select
    share_id,
    (entry.ordinality - 1)::integer,
    case when entry.value ->> 'role' = 'assistant' then 'assistant' else 'user' end,
    left(coalesce(entry.value ->> 'content', ''), 100000)
  from jsonb_array_elements(target_messages) with ordinality as entry(value, ordinality);

  select count(*) into total
  from public.shared_conversation_messages
  where shared_conversation_id = share_id;

  update public.shared_conversations
  set message_count = total, updated_at = now()
  where id = share_id;

  insert into public.shared_conversation_grants (
    shared_conversation_id, grantee_user_id, grantee_label, granted_by_user_id
  ) values (
    share_id, recipient_user_id, lower(trim(target_email)), current_user_id
  )
  on conflict (shared_conversation_id, grantee_user_id) where revoked_at is null
  do nothing;

  return share_id;
end;
$$;

create or replace function private.revoke_conversation_share(target_grant_id uuid)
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

  update public.shared_conversation_grants as grant_row
  set revoked_at = now()
  where grant_row.id = target_grant_id
    and grant_row.revoked_at is null
    and exists (
      select 1 from public.shared_conversations as share
      where share.id = grant_row.shared_conversation_id
        and share.owner_user_id = current_user_id
    );
  get diagnostics affected = row_count;
  if affected = 0 then
    raise insufficient_privilege using message = 'You cannot manage sharing for that conversation.';
  end if;
  return true;
end;
$$;

create or replace function private.delete_shared_conversation(target_share_id uuid)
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

  delete from public.shared_conversations
  where id = target_share_id and owner_user_id = current_user_id;
  get diagnostics affected = row_count;
  if affected = 0 then
    raise insufficient_privilege using message = 'You cannot manage that shared conversation.';
  end if;
  return true;
end;
$$;

create or replace function public.share_conversation(
  target_organization_id uuid,
  target_conversation_id text,
  target_workspace_mode text,
  target_title text,
  target_messages jsonb,
  target_email text
)
returns uuid
language sql
security invoker
set search_path = ''
as $$
  select private.share_conversation(
    target_organization_id, target_conversation_id, target_workspace_mode,
    target_title, target_messages, target_email
  );
$$;

create or replace function public.revoke_conversation_share(target_grant_id uuid)
returns boolean
language sql
security invoker
set search_path = ''
as $$
  select private.revoke_conversation_share(target_grant_id);
$$;

create or replace function public.delete_shared_conversation(target_share_id uuid)
returns boolean
language sql
security invoker
set search_path = ''
as $$
  select private.delete_shared_conversation(target_share_id);
$$;

revoke all on function private.can_view_shared_conversation(uuid) from public, anon;
grant execute on function private.can_view_shared_conversation(uuid) to authenticated;
revoke all on function private.share_conversation(uuid, text, text, text, jsonb, text) from public, anon;
grant execute on function private.share_conversation(uuid, text, text, text, jsonb, text) to authenticated;
revoke all on function public.share_conversation(uuid, text, text, text, jsonb, text) from public, anon;
grant execute on function public.share_conversation(uuid, text, text, text, jsonb, text) to authenticated;
revoke all on function private.revoke_conversation_share(uuid) from public, anon;
grant execute on function private.revoke_conversation_share(uuid) to authenticated;
revoke all on function public.revoke_conversation_share(uuid) from public, anon;
grant execute on function public.revoke_conversation_share(uuid) to authenticated;
revoke all on function private.delete_shared_conversation(uuid) from public, anon;
grant execute on function private.delete_shared_conversation(uuid) to authenticated;
revoke all on function public.delete_shared_conversation(uuid) from public, anon;
grant execute on function public.delete_shared_conversation(uuid) to authenticated;
