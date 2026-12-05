-- Record owner control intent in the same transaction as desired_state. Worker
-- polling alone can miss a quick takeover -> resume; acceptance must retain it.
create or replace function private.control_browser_session(
  target_session_id uuid,
  target_action text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := (select auth.uid());
  target_state text;
  controlled_session public.browser_sessions%rowtype;
begin
  if target_action not in ('pause', 'resume', 'takeover', 'cancel') then
    raise check_violation using message = 'Unsupported browser session action.';
  end if;
  target_state := case target_action
    when 'pause' then 'paused'
    when 'resume' then 'running'
    when 'takeover' then 'takeover'
    else 'cancelled'
  end;
  update public.browser_sessions
  set desired_state = target_state, updated_at = now()
  where id = target_session_id
    and owner_user_id = current_user_id
    and status not in ('completed', 'failed', 'cancelled')
  returning * into controlled_session;
  if not found then raise insufficient_privilege using message = 'Browser session is not available.'; end if;
  insert into public.browser_session_events (
    organization_id, browser_session_id, owner_user_id, event_type, summary, metadata
  ) values (
    controlled_session.organization_id, controlled_session.id, controlled_session.owner_user_id,
    'requested', 'Owner requested browser control: ' || target_action,
    jsonb_build_object('source', 'owner_control_rpc', 'action', target_action)
  );
end;
$$;

-- The evidence endpoint must fail closed on an old/mixed schema: absence of an
-- event only proves no takeover when the atomic owner-control writer exists.
create or replace function public.browser_control_event_contract()
returns text
language sql
immutable
security invoker
set search_path = ''
as $$ select 'owner-control-events-v1'::text; $$;
revoke all on function public.browser_control_event_contract() from public, anon;
grant execute on function public.browser_control_event_contract() to authenticated, service_role;
