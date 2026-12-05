-- One Slack thread = one conversation.
--
-- The session id is derived from
-- hash(team : user : channel : coalesce(thread_ts, …)), and the fallback used to
-- be the literal 'root'. Every top-level DM therefore landed in a single endless
-- session: ask about a contract, then about a news digest, and Hermes carried
-- both in one context with no way to separate them.
--
-- The fallback is now the message's own ts, which lines up exactly with how the
-- worker replies. deliver_personal_slack opens a thread on the incoming message
-- when it is not already in one, so that thread's thread_ts *is* that message's
-- ts — a top-level message and every follow-up inside its thread hash to the
-- same session, while the next top-level message starts a clean one.
--
--   top-level ts=X          -> hash(…X)   new topic
--     └ reply in thread     -> thread_ts=X -> hash(…X)   same topic, keeps context
--   top-level ts=Y          -> hash(…Y)   clean topic
--
-- Verified on the live pilot 2026-08-06 with all three cases.
--
-- Only the fallback expression changes; the body is otherwise identical to
-- 20260805234300. Existing 'root' sessions keep their history — new messages
-- simply stop being appended to them.

create or replace function public.enqueue_personal_slack_event(
  target_team_id text,
  target_user_id text,
  target_channel_id text,
  target_event_id text,
  target_message_ts text,
  target_thread_ts text,
  target_message text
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
  stable_route_hash text;
  stable_conversation_id text;
  stable_session_id text;
begin
  if target_team_id !~ '^[A-Z0-9]{2,32}$'
    or target_user_id !~ '^[A-Z0-9]{2,32}$'
    or target_channel_id !~ '^D[A-Z0-9]{1,31}$'
    or target_event_id !~ '^[A-Za-z0-9_-]{2,80}$'
    or target_message_ts !~ '^[0-9]{1,20}\.[0-9]{1,20}$'
    or (target_thread_ts is not null and target_thread_ts !~ '^[0-9]{1,20}\.[0-9]{1,20}$')
    or length(trim(target_message)) not between 1 and 20000 then
    raise invalid_parameter_value using message = 'Invalid personal Slack event.';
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

  stable_route_hash := left(encode(extensions.digest(
    target_team_id || ':' || target_user_id || ':' || target_channel_id || ':' ||
      coalesce(target_thread_ts, target_message_ts),
    'sha256'
  ), 'hex'), 40);
  stable_conversation_id := 'slack_' || stable_route_hash;
  stable_session_id := 'slack_personal_' || stable_route_hash;

  insert into public.runtime_jobs (
    organization_id,
    user_id,
    conversation_id,
    session_id,
    message,
    workspace_mode,
    source,
    source_metadata
  ) values (
    resolved_organization_id,
    resolved_user_id,
    stable_conversation_id,
    stable_session_id,
    trim(target_message),
    'personal',
    'slack_personal',
    jsonb_build_object(
      'delivery_origin', 'slack',
      'slack_team_id', target_team_id,
      'slack_user_id', target_user_id,
      'slack_channel_id', target_channel_id,
      'slack_message_ts', target_message_ts,
      'slack_thread_ts', target_thread_ts
    )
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
