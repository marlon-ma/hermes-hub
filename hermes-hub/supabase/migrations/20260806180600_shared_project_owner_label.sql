-- Recipients need to see who shared a project with them. auth.users is not
-- readable by the authenticated role, and joining through it at read time would
-- mean another definer function on the hot path. Denormalize the label at share
-- time instead: private.share_project already runs as definer and already has
-- the owner's row in hand.

alter table public.shared_projects
  add column if not exists owner_label text not null default 'A teammate'
  check (length(owner_label) between 1 and 320);

grant select (owner_label) on public.shared_projects to authenticated;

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
  current_user_label text;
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

  select coalesce(nullif(trim(account.email), ''), 'A teammate')
  into current_user_label
  from auth.users as account
  where account.id = current_user_id;
  current_user_label := coalesce(current_user_label, 'A teammate');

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
    organization_id, owner_user_id, owner_label, source_conversation_id,
    source_workspace_mode, title, message_count,
    sensitive_data_detected, redaction_summary, redaction_applied
  ) values (
    target_organization_id, current_user_id, current_user_label,
    trim(target_conversation_id), target_workspace_mode, trim(target_title), 0,
    coalesce(target_sensitive_detected, false),
    coalesce(target_redaction_summary, '{}'::jsonb),
    coalesce(target_redaction_applied, false)
  )
  on conflict (owner_user_id, source_conversation_id) do update set
    owner_label = excluded.owner_label,
    title = excluded.title,
    sensitive_data_detected = excluded.sensitive_data_detected,
    redaction_summary = excluded.redaction_summary,
    redaction_applied = excluded.redaction_applied,
    updated_at = now()
  returning id into project_id;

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
