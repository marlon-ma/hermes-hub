-- Personal Slack is an ingress/egress adapter for an employee-owned Runtime.
-- Slack tokens never live in this database or in the Personal container.

alter table public.platform_identities
  add column if not exists metadata jsonb not null default '{}'::jsonb;

alter table public.platform_identities
  add constraint platform_identities_metadata_object
  check (jsonb_typeof(metadata) = 'object' and octet_length(metadata::text) <= 4096);

create unique index platform_identities_user_provider_idx
  on public.platform_identities (user_id, provider);

create table public.personal_slack_deliveries (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  runtime_id uuid not null references public.runtime_instances(id) on delete restrict,
  runtime_job_id uuid not null references public.runtime_jobs(id) on delete cascade,
  slack_team_id text not null check (slack_team_id ~ '^[A-Z0-9]{2,32}$'),
  slack_user_id text not null check (slack_user_id ~ '^[A-Z0-9]{2,32}$'),
  slack_channel_id text not null check (slack_channel_id ~ '^D[A-Z0-9]{1,31}$'),
  slack_event_id text not null check (slack_event_id ~ '^[A-Za-z0-9_-]{2,80}$'),
  slack_message_ts text not null check (slack_message_ts ~ '^[0-9]{1,20}\.[0-9]{1,20}$'),
  slack_thread_ts text check (slack_thread_ts is null or slack_thread_ts ~ '^[0-9]{1,20}\.[0-9]{1,20}$'),
  status text not null default 'pending' check (status in ('pending', 'sent', 'failed')),
  error_code text check (error_code is null or error_code ~ '^[a-z0-9_]{1,80}$'),
  delivered_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (slack_team_id, slack_event_id),
  unique (runtime_job_id)
);

create index personal_slack_deliveries_worker_queue_idx
  on public.personal_slack_deliveries (runtime_id, status, created_at)
  where status = 'pending';

create index personal_slack_deliveries_owner_idx
  on public.personal_slack_deliveries (user_id, created_at desc);

create or replace function private.enforce_personal_slack_delivery_transition()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.organization_id <> new.organization_id
    or old.user_id <> new.user_id
    or old.runtime_id <> new.runtime_id
    or old.runtime_job_id <> new.runtime_job_id
    or old.slack_team_id <> new.slack_team_id
    or old.slack_user_id <> new.slack_user_id
    or old.slack_channel_id <> new.slack_channel_id
    or old.slack_event_id <> new.slack_event_id
    or old.slack_message_ts <> new.slack_message_ts
    or old.slack_thread_ts is distinct from new.slack_thread_ts
    or old.created_at <> new.created_at then
    raise insufficient_privilege using message = 'Slack delivery identity is immutable.';
  end if;

  if old.status <> 'pending' or new.status not in ('sent', 'failed') then
    raise insufficient_privilege using message = 'Invalid Slack delivery transition.';
  end if;
  if not (select private.runtime_worker_serves_runtime(old.runtime_id)) then
    raise insufficient_privilege using message = 'Only the assigned Runtime Worker can finish delivery.';
  end if;

  new.delivered_at := now();
  new.updated_at := now();
  return new;
end;
$$;

revoke all on function private.enforce_personal_slack_delivery_transition()
  from public, anon, authenticated;

create trigger enforce_personal_slack_delivery_transition
before update on public.personal_slack_deliveries
for each row execute function private.enforce_personal_slack_delivery_transition();

alter table public.personal_slack_deliveries enable row level security;

create policy "users view their personal Slack deliveries"
on public.personal_slack_deliveries
for select to authenticated
using (
  user_id = (select auth.uid())
  and (select private.is_org_member(organization_id))
);

create policy "workers view assigned personal Slack deliveries"
on public.personal_slack_deliveries
for select to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)));

create policy "workers finish assigned personal Slack deliveries"
on public.personal_slack_deliveries
for update to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)))
with check ((select private.runtime_worker_serves_runtime(runtime_id)));

revoke all on public.personal_slack_deliveries from public, anon, authenticated;
grant select (
  id,
  organization_id,
  user_id,
  runtime_id,
  runtime_job_id,
  slack_team_id,
  slack_user_id,
  slack_channel_id,
  slack_event_id,
  slack_message_ts,
  slack_thread_ts,
  status,
  error_code,
  delivered_at,
  created_at,
  updated_at
) on public.personal_slack_deliveries to authenticated;
grant update (status, error_code, delivered_at, updated_at)
  on public.personal_slack_deliveries to authenticated;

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

  stable_session_id := 'slack_personal_' || left(
    encode(extensions.digest(target_team_id || ':' || target_user_id || ':' || target_channel_id, 'sha256'), 'hex'),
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

revoke all on function public.enqueue_personal_slack_event(text, text, text, text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.enqueue_personal_slack_event(text, text, text, text, text, text, text)
  to service_role;

-- OAuth callbacks are the only identity writer. Employees can inspect and
-- disconnect their own binding, but cannot forge immutable provider IDs by
-- writing directly through the public Data API.
revoke insert, update on public.platform_identities from authenticated;
