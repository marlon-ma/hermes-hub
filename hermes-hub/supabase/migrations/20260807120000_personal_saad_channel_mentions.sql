-- Personal Saad joins shared channels: an @mention routes to the *speaker's*
-- own Runtime (never the inviter's), so the app stays a carrier and each reply
-- carries the owner's byline. DM ingress is unchanged; only the channel-id
-- shape widens (D = DM, C = public channel, G = private channel/group).

alter table public.personal_slack_deliveries
  drop constraint personal_slack_deliveries_slack_channel_id_check;

alter table public.personal_slack_deliveries
  add constraint personal_slack_deliveries_slack_channel_id_check
  check (slack_channel_id ~ '^[CDG][A-Z0-9]{1,31}$');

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
  created_conversation_id uuid := gen_random_uuid();
  stable_session_id text;
  session_scope text;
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

  -- A DM session spans the whole conversation pane (unchanged since launch —
  -- existing sessions must keep resuming). A channel mention scopes to its
  -- thread instead: the mention's own ts roots a new thread, a mention inside
  -- a thread carries thread_ts, so every (speaker, thread) pair is one session
  -- and two people in the same thread still get their own agents.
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
    workspace_mode
  ) values (
    resolved_organization_id,
    resolved_user_id,
    created_conversation_id::text,
    stable_session_id,
    trim(target_message),
    'personal'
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
