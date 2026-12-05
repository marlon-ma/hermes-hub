create or replace function private.is_org_security_admin(target_organization_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.memberships
    where organization_id = target_organization_id
      and user_id = (select auth.uid())
      and status = 'active'
      and role = 'security_admin'
  );
$$;

revoke all on function private.is_org_security_admin(uuid) from public, anon, authenticated;
grant execute on function private.is_org_security_admin(uuid) to authenticated;

create table public.privacy_access_requests (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  subject_user_id uuid not null references auth.users(id) on delete cascade,
  requester_user_id uuid not null references auth.users(id) on delete restrict,
  workspace_mode text not null check (workspace_mode in ('company', 'personal')),
  requested_scopes text[] not null,
  reason text not null check (length(reason) between 20 and 1000),
  ticket_reference text check (ticket_reference is null or length(ticket_reference) between 3 and 120),
  status text not null default 'pending'
    check (status in ('pending', 'approved', 'denied', 'revoked', 'expired')),
  expires_at timestamptz not null,
  resolved_by uuid references auth.users(id) on delete set null,
  resolved_at timestamptz,
  created_at timestamptz not null default now(),
  check (subject_user_id <> requester_user_id),
  check (cardinality(requested_scopes) between 1 and 10),
  check (expires_at > created_at and expires_at <= created_at + interval '1 hour')
);

create index privacy_access_requests_subject_created_idx
  on public.privacy_access_requests (subject_user_id, created_at desc);
create index privacy_access_requests_requester_created_idx
  on public.privacy_access_requests (requester_user_id, created_at desc);
create index privacy_access_requests_pending_expiry_idx
  on public.privacy_access_requests (expires_at)
  where status = 'pending';

create or replace function private.enforce_privacy_access_transition()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.organization_id <> new.organization_id
    or old.subject_user_id <> new.subject_user_id
    or old.requester_user_id <> new.requester_user_id
    or old.workspace_mode <> new.workspace_mode
    or old.requested_scopes <> new.requested_scopes
    or old.reason <> new.reason
    or old.ticket_reference is distinct from new.ticket_reference
    or old.expires_at <> new.expires_at
    or old.created_at <> new.created_at then
    raise insufficient_privilege using message = 'Privacy access request details are immutable.';
  end if;

  if old.status = 'pending' and new.status in ('approved', 'denied') then
    new.resolved_by := (select auth.uid());
    new.resolved_at := now();
  elsif old.status = 'approved' and new.status = 'revoked' then
    new.resolved_by := (select auth.uid());
    new.resolved_at := now();
  else
    raise insufficient_privilege using message = 'Invalid privacy access request transition.';
  end if;
  return new;
end;
$$;

revoke all on function private.enforce_privacy_access_transition()
  from public, anon, authenticated;

create trigger enforce_privacy_access_transition
before update on public.privacy_access_requests
for each row execute function private.enforce_privacy_access_transition();

create or replace function private.audit_privacy_access_request()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.audit_events (
    organization_id,
    subject_user_id,
    actor_type,
    actor_id,
    event_type,
    object_type,
    object_id,
    metadata
  ) values (
    new.organization_id,
    new.subject_user_id,
    'user',
    coalesce((select auth.uid())::text, 'system'),
    case when tg_op = 'INSERT' then 'privacy_access_requested'
      else 'privacy_access_' || new.status end,
    'privacy_access_request',
    new.id::text,
    jsonb_build_object(
      'workspace_mode', new.workspace_mode,
      'requested_scopes', new.requested_scopes,
      'status', new.status,
      'expires_at', new.expires_at
    )
  );
  return new;
end;
$$;

revoke all on function private.audit_privacy_access_request()
  from public, anon, authenticated;

create trigger audit_privacy_access_request
after insert or update of status on public.privacy_access_requests
for each row execute function private.audit_privacy_access_request();

alter table public.privacy_access_requests enable row level security;

create policy "subjects and security admins view privacy access requests"
on public.privacy_access_requests
for select to authenticated
using (
  subject_user_id = (select auth.uid())
  or requester_user_id = (select auth.uid())
  or (select private.is_org_security_admin(organization_id))
);

create policy "security admins request emergency access"
on public.privacy_access_requests
for insert to authenticated
with check (
  requester_user_id = (select auth.uid())
  and subject_user_id <> (select auth.uid())
  and (select private.is_org_security_admin(organization_id))
);

create policy "subjects decide emergency access"
on public.privacy_access_requests
for update to authenticated
using (
  subject_user_id = (select auth.uid())
  and status in ('pending', 'approved')
)
with check (
  subject_user_id = (select auth.uid())
  and status in ('approved', 'denied', 'revoked')
);

revoke all on public.privacy_access_requests from public, anon, authenticated;
grant select on public.privacy_access_requests to authenticated;
grant insert (
  organization_id,
  subject_user_id,
  requester_user_id,
  workspace_mode,
  requested_scopes,
  reason,
  ticket_reference,
  expires_at
) on public.privacy_access_requests to authenticated;
grant update (status) on public.privacy_access_requests to authenticated;
