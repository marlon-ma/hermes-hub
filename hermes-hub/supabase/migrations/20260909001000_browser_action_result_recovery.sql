-- Read-only recovery after a broker wait ends. Both identifiers must belong to
-- the authenticated profile. These functions never enqueue browser work.
create or replace function private.browser_action_result_for_profile(
  target_runtime_id uuid, target_profile text, target_session_id text, target_action_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare resolved_installation_id uuid;
begin
  resolved_installation_id := private.browser_installation_for_profile(target_runtime_id,target_profile);
  if target_session_id is null or target_action_id is null
    or target_session_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    or target_action_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
  then raise check_violation using message = 'Browser session and action ids must be valid UUIDs.'; end if;
  if not exists (
    select 1 from public.browser_actions action
    join public.browser_sessions session on session.id = action.browser_session_id
    where action.id = target_action_id::uuid and session.id = target_session_id::uuid
      and action.installation_id = resolved_installation_id and session.installation_id = resolved_installation_id
  ) then raise insufficient_privilege using message = 'agent_context_mismatch'; end if;
  return private.browser_action_status(target_runtime_id,target_action_id);
end;
$$;
create or replace function public.browser_action_result_for_profile(
  target_runtime_id uuid, target_profile text, target_session_id text, target_action_id text
) returns jsonb language sql security invoker set search_path = '' as $$
  select private.browser_action_result_for_profile(target_runtime_id,target_profile,target_session_id,target_action_id);
$$;
create or replace function private.browser_session_status_for_profile(
  target_runtime_id uuid, target_profile text, target_session_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare resolved_installation_id uuid;
begin
  resolved_installation_id := private.browser_installation_for_profile(target_runtime_id,target_profile);
  if target_session_id is null or target_session_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
  then raise check_violation using message = 'Browser session id must be a valid UUID.'; end if;
  if not exists (select 1 from public.browser_sessions session
    where session.id = target_session_id::uuid and session.installation_id = resolved_installation_id)
  then raise insufficient_privilege using message = 'agent_context_mismatch'; end if;
  return private.browser_session_status_for_runtime(target_runtime_id,target_session_id);
end;
$$;
create or replace function public.browser_session_status_for_profile(
  target_runtime_id uuid, target_profile text, target_session_id text
) returns jsonb language sql security invoker set search_path = '' as $$
  select private.browser_session_status_for_profile(target_runtime_id,target_profile,target_session_id);
$$;
revoke all on function private.browser_action_result_for_profile(uuid,text,text,text) from public, anon;
revoke all on function public.browser_action_result_for_profile(uuid,text,text,text) from public, anon;
revoke all on function private.browser_session_status_for_profile(uuid,text,text) from public, anon;
revoke all on function public.browser_session_status_for_profile(uuid,text,text) from public, anon;
grant execute on function private.browser_action_result_for_profile(uuid,text,text,text) to authenticated;
grant execute on function public.browser_action_result_for_profile(uuid,text,text,text) to authenticated;
grant execute on function private.browser_session_status_for_profile(uuid,text,text) to authenticated;
grant execute on function public.browser_session_status_for_profile(uuid,text,text) to authenticated;
