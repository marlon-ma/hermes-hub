-- Keep Personal Saad conversations continuous across Slack and the dashboard.
-- Source routing is derived inside Postgres; authenticated clients cannot forge it.

alter table public.runtime_jobs
  add column source text not null default 'dashboard',
  add column source_metadata jsonb not null default '{}'::jsonb;

alter table public.runtime_jobs
  add constraint runtime_jobs_source_allowed
    check (source in ('dashboard', 'slack_personal')),
  add constraint runtime_jobs_source_metadata_object
    check (
      jsonb_typeof(source_metadata) = 'object'
      and octet_length(source_metadata::text) <= 4096
    );

create index runtime_jobs_conversation_source_idx
  on public.runtime_jobs (organization_id, user_id, conversation_id, created_at desc);

create or replace function private.inherit_runtime_job_conversation_source()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  previous_job public.runtime_jobs%rowtype;
begin
  -- Slack ingress sets its source explicitly from the server-only RPC. Dashboard
  -- inserts receive the default and may inherit a verified Slack conversation.
  if new.source <> 'dashboard' or new.workspace_mode <> 'personal' then
    return new;
  end if;

  select job.* into previous_job
  from public.runtime_jobs as job
  where job.organization_id = new.organization_id
    and job.user_id = new.user_id
    and job.conversation_id = new.conversation_id
    and job.workspace_mode = 'personal'
  order by job.created_at desc
  limit 1;

  if previous_job.source = 'slack_personal' then
    new.source := 'slack_personal';
    new.source_metadata := previous_job.source_metadata ||
      jsonb_build_object('delivery_origin', 'dashboard');
    new.session_id := previous_job.session_id;
  end if;

  return new;
end;
$$;

revoke all on function private.inherit_runtime_job_conversation_source()
  from public, anon, authenticated;

create trigger inherit_runtime_job_conversation_source
before insert on public.runtime_jobs
for each row execute function private.inherit_runtime_job_conversation_source();

create or replace function private.queue_dashboard_personal_slack_delivery()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  resolved_runtime_id uuid;
  team_id text := new.source_metadata->>'slack_team_id';
  slack_user_id text := new.source_metadata->>'slack_user_id';
  channel_id text := new.source_metadata->>'slack_channel_id';
  message_ts text := new.source_metadata->>'slack_message_ts';
  thread_ts text := nullif(new.source_metadata->>'slack_thread_ts', '');
begin
  if new.source <> 'slack_personal'
    or new.source_metadata->>'delivery_origin' <> 'dashboard' then
    return new;
  end if;

  select access.runtime_id into resolved_runtime_id
  from public.runtime_workspace_access as access
  join public.runtime_instances as runtime
    on runtime.id = access.runtime_id
    and runtime.organization_id = new.organization_id
    and runtime.user_id = new.user_id
    and runtime.workspace_mode = 'personal'
    and runtime.status = 'ready'
  where access.organization_id = new.organization_id
    and access.user_id = new.user_id
    and access.workspace_mode = 'personal'
    and access.enabled
  limit 1;

  if resolved_runtime_id is null
    or team_id !~ '^[A-Z0-9]{2,32}$'
    or slack_user_id !~ '^[A-Z0-9]{2,32}$'
    or channel_id !~ '^D[A-Z0-9]{1,31}$'
    or message_ts !~ '^[0-9]{1,20}\.[0-9]{1,20}$'
    or (thread_ts is not null and thread_ts !~ '^[0-9]{1,20}\.[0-9]{1,20}$') then
    raise invalid_parameter_value using message = 'Invalid inherited Personal Slack route.';
  end if;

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
    new.organization_id,
    new.user_id,
    resolved_runtime_id,
    new.id,
    team_id,
    slack_user_id,
    channel_id,
    'dashboard_' || replace(new.id::text, '-', ''),
    message_ts,
    thread_ts
  );

  return new;
end;
$$;

revoke all on function private.queue_dashboard_personal_slack_delivery()
  from public, anon, authenticated;

create trigger queue_dashboard_personal_slack_delivery
after insert on public.runtime_jobs
for each row execute function private.queue_dashboard_personal_slack_delivery();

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
      coalesce(target_thread_ts, 'root'),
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

revoke all on function public.enqueue_personal_slack_event(text, text, text, text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.enqueue_personal_slack_event(text, text, text, text, text, text, text)
  to service_role;

-- Keep source routing server-derived. Clients may read it but cannot write it.
revoke insert (source, source_metadata) on public.runtime_jobs from authenticated;
