-- Slack → runtime file attachments, leg 1 of the files feature: the webhook
-- may now pass a bounded list of Slack file references alongside the message.
-- Only ids/mimetypes/names transit Supabase (runtime_jobs.source_metadata is
-- capped at 4096 bytes — 20260805234300); the bytes flow webhook → worker →
-- container and are never persisted here. url_private is deliberately never
-- stored: a Slack file URL embeds workspace access.
--
-- The 7-arg function is dropped rather than overloaded: PostgREST resolves
-- rpc calls by named-argument match and two overloads where one has a
-- defaulted extra arg are ambiguous for 7-arg calls.

drop function if exists public.enqueue_personal_slack_event(text, text, text, text, text, text, text);

create or replace function public.enqueue_personal_slack_event(
  target_team_id text,
  target_user_id text,
  target_channel_id text,
  target_event_id text,
  target_message_ts text,
  target_thread_ts text,
  target_message text,
  target_files jsonb default null
)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  resolved_organization_id uuid;
  resolved_user_id uuid;
  resolved_runtime_id uuid;
  created_job_id uuid;
  created_conversation_id uuid := gen_random_uuid();
  stable_session_id text;
  session_scope text;
  clean_files jsonb := null;
begin
  if target_team_id !~ '^[A-Z0-9]{2,32}$'
    or target_user_id !~ '^[A-Z0-9]{2,32}$'
    or target_channel_id !~ '^[CDG][A-Z0-9]{1,31}$'
    or target_event_id !~ '^[A-Za-z0-9_-]{2,80}$'
    or target_message_ts !~ '^[0-9]{1,20}\.[0-9]{1,20}$'
    or (target_thread_ts is not null and target_thread_ts !~ '^[0-9]{1,20}\.[0-9]{1,20}$')
    or length(trim(target_message)) not between 1 and 20000 then
    raise invalid_parameter_value using message = 'Invalid personal Slack event.';
  end if;

  if target_files is not null then
    if jsonb_typeof(target_files) <> 'array' or jsonb_array_length(target_files) > 4 then
      raise invalid_parameter_value using message = 'Invalid Slack file list.';
    end if;
    select jsonb_agg(jsonb_build_object(
      'id', entry->>'id',
      'mimetype', entry->>'mimetype',
      'name', left(coalesce(entry->>'name', 'attachment'), 200)
    ))
    into clean_files
    from jsonb_array_elements(target_files) as entry
    where (entry->>'id') ~ '^F[A-Z0-9]{6,32}$'
      and (entry->>'mimetype') in (
        'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf'
      );
    if clean_files is not null and octet_length(clean_files::text) > 2000 then
      raise invalid_parameter_value using message = 'Slack file list too large.';
    end if;
  end if;

  select identity.organization_id, identity.user_id, access.runtime_id
    into resolved_organization_id, resolved_user_id, resolved_runtime_id
  from public.platform_identities as identity
  join public.runtime_workspace_access as access
    on access.organization_id = identity.organization_id
    and access.user_id = identity.user_id
    and access.workspace_mode = 'personal'
    and access.enabled
  join public.runtime_instances as runtime
    on runtime.id = access.runtime_id
    and runtime.workspace_mode = 'personal'
    and runtime.user_id = identity.user_id
    and runtime.status = 'ready'
  where identity.provider = 'slack_personal'
    and identity.provider_tenant_id = target_team_id
    and identity.provider_user_id = target_user_id;

  if resolved_runtime_id is null then
    return null;
  end if;

  -- Session scoping unchanged from 20260807120000: DM sessions span the
  -- conversation pane; channel mentions scope per thread.
  session_scope := target_team_id || ':' || target_user_id || ':' || target_channel_id;
  if target_channel_id !~ '^D' then
    session_scope := session_scope || ':' || coalesce(target_thread_ts, target_message_ts);
  end if;
  stable_session_id := 'slack_personal_' || left(
    encode(extensions.digest(session_scope, 'sha256'), 'hex'),
    40
  );

  insert into public.runtime_jobs (
    organization_id,
    user_id,
    conversation_id,
    session_id,
    message,
    workspace_mode,
    source_metadata
  ) values (
    resolved_organization_id,
    resolved_user_id,
    created_conversation_id::text,
    stable_session_id,
    trim(target_message),
    'personal',
    case
      when clean_files is not null and jsonb_array_length(clean_files) > 0
        then jsonb_build_object('slack_files', clean_files)
      else '{}'::jsonb
    end
  ) returning id into created_job_id;

  insert into public.personal_slack_deliveries (
    organization_id,
    user_id,
    runtime_id,
    runtime_job_id,
    slack_team_id,
    slack_user_id,
    slack_channel_id,
    slack_event_id,
    slack_message_ts,
    slack_thread_ts
  ) values (
    resolved_organization_id,
    resolved_user_id,
    resolved_runtime_id,
    created_job_id,
    target_team_id,
    target_user_id,
    target_channel_id,
    target_event_id,
    target_message_ts,
    target_thread_ts
  );

  return created_job_id;
exception
  when unique_violation then
    return null;
end;
$$;

revoke all on function public.enqueue_personal_slack_event(text, text, text, text, text, text, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.enqueue_personal_slack_event(text, text, text, text, text, text, text, jsonb)
  to service_role;

-- The worker reads slack_files back off the claimed job row.
grant select (source_metadata) on public.runtime_jobs to authenticated;
