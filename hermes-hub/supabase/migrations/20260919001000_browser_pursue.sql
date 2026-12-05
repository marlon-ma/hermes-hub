-- Bounded Jev runs use the existing session authorization and ownership boundary.
alter table public.browser_actions
  drop constraint browser_actions_action_check,
  add constraint browser_actions_action_check check (action in (
    'navigate', 'click', 'type', 'screenshot', 'extract', 'scroll', 'wait', 'upload', 'observe', 'select_option', 'press_key', 'pursue'
  ));

create or replace function private.request_browser_action(
  target_runtime_id uuid,
  target_slug text,
  target_installation_id text,
  target_session_id text,
  target_action text,
  target_args jsonb
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  installation public.agent_installations%rowtype;
  browser_policy public.agent_browser_policies%rowtype;
  session_row public.browser_sessions%rowtype;
  required_level smallint;
  action_id uuid;
  navigate_url text;
  navigate_host text;
  selector text;
  wait_ms integer;
  upload_name text;
  args_ceiling integer;
begin
  installation := private.resolve_runtime_installation(
    target_runtime_id, target_slug, target_installation_id
  );
  if target_session_id is null
    or target_session_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
  then
    raise check_violation using message = 'Browser session id is invalid.';
  end if;
  -- 3MB of base64 is roughly a 2MB file: comfortably more than a resume, far
  -- less than anything worth smuggling through the action queue.
  args_ceiling := case when target_action = 'upload' then 3145728 else 16384 end;
  if target_args is null or jsonb_typeof(target_args) <> 'object'
    or octet_length(target_args::text) > args_ceiling
  then
    raise check_violation using message = 'Browser action arguments are invalid.';
  end if;

  select * into session_row
  from public.browser_sessions
  where id = target_session_id::uuid;
  if session_row.id is null or session_row.installation_id <> installation.id then
    raise insufficient_privilege using message = 'This Agent does not own that browser session.';
  end if;
  if session_row.status <> 'running' or session_row.desired_state <> 'running' then
    raise object_not_in_prerequisite_state using message = 'The browser session is not running.';
  end if;
  if session_row.expires_at <= now() then
    raise object_not_in_prerequisite_state using message = 'The browser session has expired.';
  end if;

  select policy.* into browser_policy
  from public.agent_browser_policies as policy
  where policy.installation_id = installation.id;
  if browser_policy.id is null or not browser_policy.enabled then
    raise insufficient_privilege using message = 'Browser access is disabled for this Agent.';
  end if;

  required_level := case target_action
    when 'upload' then 3
    when 'pursue' then 2
    when 'click' then 2
    when 'type' then 2
    when 'select_option' then 2
    when 'press_key' then 2
    when 'navigate' then 1
    else 0
  end;
  if target_action not in (
    'navigate', 'click', 'type', 'screenshot', 'extract', 'scroll', 'wait', 'upload', 'observe', 'select_option', 'press_key', 'pursue'
  ) then
    raise check_violation using message = 'Unsupported browser action.';
  end if;
  if required_level > session_row.action_level then
    raise insufficient_privilege using message = 'This browser session is not approved for that action level.';
  end if;
  if required_level > browser_policy.maximum_action_level then
    raise insufficient_privilege using message = 'The action exceeds this Agent''s maximum action level.';
  end if;

  -- The whole bounded run requires the session's existing level-2 authorization.
  -- It cannot upload or raise the approved action level.
  if target_action = 'pursue' then
    if jsonb_typeof(target_args -> 'goal') is distinct from 'string'
      or char_length(trim(coalesce(target_args ->> 'goal', ''))) not between 1 and 8000
      or (target_args - 'goal' - 'max_steps') <> '{}'::jsonb
    then
      raise check_violation using message = 'pursue requires a bounded goal and max_steps only.';
    end if;
    if target_args ? 'max_steps' then
      if jsonb_typeof(target_args -> 'max_steps') is distinct from 'number'
        or (target_args ->> 'max_steps') !~ '^[0-9]+$'
        or (target_args ->> 'max_steps')::numeric not between 1 and 40
      then
        raise check_violation using message = 'pursue max_steps must be an integer from 1 to 40.';
      end if;
    end if;
  end if;

  if target_action = 'navigate' then
    navigate_url := trim(coalesce(target_args ->> 'url', ''));
    if navigate_url !~ '^https?://' then
      raise check_violation using message = 'navigate requires an absolute http(s) url.';
    end if;
    navigate_host := lower(split_part(split_part(regexp_replace(navigate_url, '^https?://', '', 'i'), '/', 1), ':', 1));
    if not private.browser_domain_allowed(navigate_host, browser_policy.allowed_domains) then
      raise insufficient_privilege using message = 'The navigation target is outside this Agent''s allowlist.';
    end if;
  end if;
  if target_action in ('click', 'type', 'upload', 'select_option', 'press_key') then
    if target_args ? 'ref' then
      if target_args ? 'selector'
        or coalesce(target_args ->> 'ref', '') !~ '^c[1-9][0-9]{0,3}$'
        or char_length(coalesce(target_args ->> 'snapshot_id', '')) not between 1 and 64
      then
        raise check_violation using message = 'A control ref requires its snapshot_id and no selector.';
      end if;
    else
      selector := trim(coalesce(target_args ->> 'selector', ''));
      if char_length(selector) not between 1 and 500 then
        raise check_violation using message = 'A selector or ref with snapshot_id is required.';
      end if;
    end if;
  end if;
  if target_action = 'select_option' then
    if (target_args ? 'value') = (target_args ? 'label')
      or jsonb_typeof(coalesce(target_args -> 'value', target_args -> 'label')) <> 'string'
      or char_length(coalesce(target_args ->> 'value', target_args ->> 'label')) > 1000
    then
      raise check_violation using message = 'select_option requires exactly one string value or label.';
    end if;
  end if;
  if target_action = 'press_key' then
    if coalesce(target_args ->> 'key', '') not in (
      'Enter', 'Tab', 'Shift+Tab', 'Escape', 'Space', 'ArrowUp', 'ArrowDown',
      'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Backspace', 'Delete'
    ) then
      raise check_violation using message = 'press_key requires a supported form-navigation key.';
    end if;
  end if;
  if target_action = 'type' then
    if char_length(coalesce(target_args ->> 'text', '')) > 20000 then
      raise check_violation using message = 'Typed text is too large.';
    end if;
  end if;
  if target_action = 'upload' then
    upload_name := trim(coalesce(target_args ->> 'filename', ''));
    -- A plain file name, never a path: the worker hands this to the page as
    -- the attachment's name and must not be able to walk a directory with it.
    if upload_name !~ '^[A-Za-z0-9][A-Za-z0-9 ._-]{0,127}\.[A-Za-z0-9]{1,8}$' then
      raise check_violation using message = 'upload requires a simple file name with an extension.';
    end if;
    if coalesce(target_args ->> 'content_base64', '') = '' then
      raise check_violation using message = 'upload requires file content.';
    end if;
  end if;
  if target_action in ('extract', 'observe') then
    selector := trim(coalesce(target_args ->> 'selector', ''));
    if char_length(selector) > 500 then
      raise check_violation using message = 'The CSS selector is too large.';
    end if;
  end if;
  if target_action = 'scroll' then
    if coalesce(target_args ->> 'direction', '') not in ('up', 'down', 'top', 'bottom') then
      raise check_violation using message = 'scroll direction must be up, down, top or bottom.';
    end if;
  end if;
  if target_action = 'wait' then
    begin
      wait_ms := (target_args ->> 'ms')::integer;
    exception when others then
      raise check_violation using message = 'wait requires an integer ms value.';
    end;
    if wait_ms is null or wait_ms < 0 or wait_ms > 30000 then
      raise check_violation using message = 'wait ms must be between 0 and 30000.';
    end if;
  end if;

  insert into public.browser_actions (
    organization_id, browser_session_id, owner_user_id, installation_id,
    action, args, provider
  ) values (
    session_row.organization_id, session_row.id, session_row.owner_user_id,
    installation.id, target_action, target_args, session_row.provider
  ) returning id into action_id;

  insert into public.browser_session_events (
    organization_id, browser_session_id, owner_user_id, event_type, domain, summary
  ) values (
    session_row.organization_id, session_row.id, session_row.owner_user_id,
    'action_requested', session_row.requested_domain,
    case
      when target_action = 'navigate' then 'Action queued: navigate ' || navigate_host
      when target_action = 'upload' then 'Action queued: upload ' || upload_name
      else 'Action queued: ' || target_action
    end
  );
  return action_id;
end;
$$;
