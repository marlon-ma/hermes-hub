create table public.computer_devices (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  owner_user_id uuid not null references auth.users(id) on delete cascade,
  display_name text not null check (char_length(display_name) between 1 and 80),
  platform text not null check (platform in ('macos', 'windows', 'linux')),
  executor text not null default 'cua_driver' check (executor in ('cua_driver')),
  token_digest text not null unique,
  status text not null default 'pending' check (status in ('pending', 'online', 'offline', 'revoked')),
  permission_mode text not null default 'bounded' check (permission_mode in ('observe', 'bounded')),
  allowed_applications text[] not null default '{}',
  maximum_action_level smallint not null default 0 check (maximum_action_level between 0 and 3),
  capabilities jsonb not null default '{}'::jsonb check (jsonb_typeof(capabilities) = 'object'),
  last_seen_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.computer_jobs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  owner_user_id uuid not null references auth.users(id) on delete cascade,
  device_id uuid not null references public.computer_devices(id) on delete cascade,
  installation_id uuid references public.agent_installations(id) on delete set null,
  action text not null check (char_length(action) between 1 and 120),
  arguments jsonb not null default '{}'::jsonb check (jsonb_typeof(arguments) = 'object'),
  action_level smallint not null default 0 check (action_level between 0 and 3),
  status text not null default 'queued' check (status in ('awaiting_approval', 'queued', 'running', 'completed', 'failed', 'cancelled')),
  approval_id uuid references public.approvals(id) on delete set null,
  result jsonb,
  error_code text,
  error_message text check (char_length(error_message) <= 1000),
  expires_at timestamptz not null,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.computer_job_events (
  id bigint generated always as identity primary key,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  owner_user_id uuid not null references auth.users(id) on delete cascade,
  device_id uuid not null references public.computer_devices(id) on delete cascade,
  job_id uuid references public.computer_jobs(id) on delete cascade,
  event_type text not null,
  summary text not null default '' check (char_length(summary) <= 500),
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz not null default now()
);

create index computer_devices_owner_idx on public.computer_devices(owner_user_id, status, updated_at desc);
create index computer_jobs_device_queue_idx on public.computer_jobs(device_id, status, created_at) where status in ('awaiting_approval', 'queued', 'running');
create index computer_job_events_owner_idx on public.computer_job_events(owner_user_id, created_at desc);

alter table public.computer_devices enable row level security;
alter table public.computer_jobs enable row level security;
alter table public.computer_job_events enable row level security;

create policy "users view their computer devices" on public.computer_devices for select to authenticated
using (owner_user_id = (select auth.uid()));
create policy "users view their computer jobs" on public.computer_jobs for select to authenticated
using (owner_user_id = (select auth.uid()));
create policy "users view their computer events" on public.computer_job_events for select to authenticated
using (owner_user_id = (select auth.uid()));

grant select on public.computer_devices, public.computer_jobs, public.computer_job_events to authenticated;

create or replace function private.create_computer_enrollment(target_organization_id uuid, target_display_name text, target_platform text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  current_user_id uuid := (select auth.uid());
  device_id uuid := gen_random_uuid();
  enrollment_token text := encode(extensions.gen_random_bytes(32), 'hex');
begin
  if current_user_id is null or not (select private.is_org_member(target_organization_id)) then
    raise insufficient_privilege using message = 'Active Hawala membership required.';
  end if;
  if char_length(trim(target_display_name)) not between 1 and 80 or target_platform not in ('macos', 'windows', 'linux') then
    raise check_violation using message = 'Invalid computer enrollment.';
  end if;
  insert into public.computer_devices(id, organization_id, owner_user_id, display_name, platform, token_digest)
  values (device_id, target_organization_id, current_user_id, trim(target_display_name), target_platform,
    encode(extensions.digest(convert_to(enrollment_token, 'UTF8'), 'sha256'), 'hex'));
  insert into public.audit_events(organization_id, subject_user_id, actor_type, actor_id, event_type, object_type, object_id, metadata)
  values(target_organization_id, current_user_id, 'user', current_user_id::text, 'computer.enrollment.created', 'computer_device', device_id::text, jsonb_build_object('platform', target_platform));
  return jsonb_build_object('device_id', device_id, 'enrollment_token', enrollment_token);
end;
$$;

create or replace function public.create_computer_enrollment(target_organization_id uuid, target_display_name text, target_platform text)
returns jsonb language sql security invoker set search_path = '' as $$
  select private.create_computer_enrollment(target_organization_id, target_display_name, target_platform);
$$;

create or replace function private.revoke_computer_device(target_device_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.computer_devices set status='revoked', revoked_at=now(), updated_at=now()
  where id=target_device_id and owner_user_id=(select auth.uid()) and status <> 'revoked';
  if not found then raise insufficient_privilege using message='Computer device is not available.'; end if;
  update public.computer_jobs set status='cancelled', completed_at=now(), updated_at=now()
  where device_id=target_device_id and status in ('awaiting_approval','queued','running');
end;
$$;

create or replace function public.revoke_computer_device(target_device_id uuid)
returns void language sql security invoker set search_path = '' as $$ select private.revoke_computer_device(target_device_id); $$;

revoke all on function private.create_computer_enrollment(uuid,text,text) from public, anon;
revoke all on function private.revoke_computer_device(uuid) from public, anon;
revoke all on function public.create_computer_enrollment(uuid,text,text) from public, anon;
revoke all on function public.revoke_computer_device(uuid) from public, anon;
grant execute on function public.create_computer_enrollment(uuid,text,text) to authenticated;
grant execute on function public.revoke_computer_device(uuid) to authenticated;
