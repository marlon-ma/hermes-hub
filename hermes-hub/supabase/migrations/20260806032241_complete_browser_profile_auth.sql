create or replace function private.complete_browser_profile_auth(target_profile_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := (select auth.uid());
  target_organization_id uuid;
begin
  select profile.organization_id into target_organization_id
  from public.browser_profiles as profile
  where profile.id = target_profile_id
    and profile.owner_user_id = current_user_id
    and profile.owner_type = 'user'
    and profile.status = 'needs_auth'
    and exists (
      select 1 from public.browser_sessions as session
      where session.browser_profile_id = profile.id
        and session.owner_user_id = current_user_id
        and session.status = 'takeover'
        and session.expires_at > now()
    );

  if target_organization_id is null then
    raise insufficient_privilege using message = 'Take over an active profile session before confirming sign-in.';
  end if;

  update public.browser_profiles
  set status = 'ready', last_authenticated_at = now(), updated_at = now()
  where id = target_profile_id;

  insert into public.audit_events (
    organization_id, subject_user_id, actor_type, actor_id, event_type,
    object_type, object_id, metadata
  ) values (
    target_organization_id, current_user_id, 'user', current_user_id::text,
    'browser.profile.authenticated', 'browser_profile', target_profile_id::text,
    jsonb_build_object('credential_location', 'isolated_browser_volume')
  );
end;
$$;

create or replace function public.complete_browser_profile_auth(target_profile_id uuid)
returns void
language sql
security invoker
set search_path = ''
as $$ select private.complete_browser_profile_auth(target_profile_id); $$;

revoke all on function private.complete_browser_profile_auth(uuid) from public, anon;
revoke all on function public.complete_browser_profile_auth(uuid) from public, anon;
grant execute on function public.complete_browser_profile_auth(uuid) to authenticated;

-- Browser profiles are lifecycle-managed only through audited RPCs. Direct
-- client writes could otherwise mark a profile ready without a live takeover.
drop policy if exists "users manage their browser profiles" on public.browser_profiles;
create policy "users view their browser profiles"
on public.browser_profiles for select to authenticated
using (owner_type = 'user' and owner_user_id = (select auth.uid()));
revoke insert, update, delete on public.browser_profiles from authenticated;
grant select on public.browser_profiles to authenticated;

-- Least-privilege worker principal. It can operate browser control-plane rows
-- but receives no employee files, memories, conversations, or credentials.
create or replace function private.is_browser_worker()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$ select coalesce((select auth.jwt() ->> 'email') = 'runtime-bridge@example.com', false); $$;

revoke all on function private.is_browser_worker() from public, anon;
grant execute on function private.is_browser_worker() to authenticated;

create policy "browser worker reads sessions"
on public.browser_sessions for select to authenticated
using ((select private.is_browser_worker()));
create policy "browser worker updates sessions"
on public.browser_sessions for update to authenticated
using ((select private.is_browser_worker()))
with check ((select private.is_browser_worker()));

create policy "browser worker reads browser policies"
on public.agent_browser_policies for select to authenticated
using ((select private.is_browser_worker()));
create policy "browser worker reads action approvals"
on public.approvals for select to authenticated
using ((select private.is_browser_worker()));
create policy "browser worker writes sanitized events"
on public.browser_session_events for insert to authenticated
with check ((select private.is_browser_worker()));

grant select, update on public.browser_sessions to authenticated;
grant select on public.agent_browser_policies to authenticated;
grant select on public.approvals to authenticated;
grant insert on public.browser_session_events to authenticated;
grant usage, select on sequence public.browser_session_events_id_seq to authenticated;
