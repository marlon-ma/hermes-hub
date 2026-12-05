-- Board is part of the native task reference, including queued commands.
-- This remains the existing command queue, not a second task lifecycle.
alter table public.runtime_agent_task_ops add column board text not null default 'default'
  check (board ~ '^[a-z0-9][a-z0-9_-]{0,63}$');
grant select (board) on public.runtime_agent_task_ops to authenticated;
alter table public.runtime_agent_task_ops drop constraint runtime_agent_task_ops_op_check;
alter table public.runtime_agent_task_ops add constraint runtime_agent_task_ops_op_check
  check(op in ('create','comment','unblock','archive','specify','reassign','complete','block','promote','schedule','reclaim','delete','request-review','request-changes','reopen-review'));

create or replace function public.enqueue_scoped_agent_task_op(
  target_runtime_id uuid,
  target_op text,
  target_title text default null,
  target_body text default null,
  target_assignee text default null,
  target_priority integer default 0,
  target_parent_task_id text default null,
  target_task_id text default null,
  target_note text default null,
  target_status text default null,
  target_workspace text default null,
  target_skills text default null,
  target_board text default 'default'
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  access_row public.runtime_workspace_access%rowtype;
  queued_count integer;
  effective_assignee text;
  new_id uuid;
begin
  if target_op not in (
    'create', 'comment', 'unblock', 'archive', 'specify',
    'reassign', 'complete', 'block', 'promote', 'schedule', 'reclaim', 'delete',
    'request-review', 'request-changes', 'reopen-review'
  ) then
    raise check_violation using message = 'Unknown task operation.';
  end if;

  select access.* into access_row
  from public.runtime_workspace_access as access
  where access.runtime_id = target_runtime_id
    and access.user_id = (select auth.uid())
    and access.enabled = true
  limit 1;
  if not found then
    raise insufficient_privilege using message = 'You do not have access to that runtime.';
  end if;

  if target_board is null or target_board !~ '^[a-z0-9][a-z0-9_-]{0,63}$' then
    raise invalid_parameter_value using message = 'Provide a valid board.';
  end if;
  effective_assignee := coalesce(nullif(trim(target_assignee), ''), 'default');
  if not private.can_control_runtime_profile_routines(target_runtime_id,
      case when effective_assignee = 'none' then 'default' else effective_assignee end) then
    raise insufficient_privilege using message = 'You cannot execute this Agent on this runtime.';
  end if;
  if target_op = 'request-review' and (target_assignee is null or trim(target_assignee) in ('', 'none')) then
    raise invalid_parameter_value using message = 'Select an authorized reviewer.';
  end if;
  if target_op = 'request-changes' and coalesce(length(trim(target_note)),0) = 0 then
    raise invalid_parameter_value using message = 'Describe the changes required.';
  end if;

  select count(*) into queued_count
  from public.runtime_agent_task_ops
  where runtime_id = target_runtime_id and status = 'queued';
  if queued_count >= 50 then
    raise check_violation using message = 'Too many pending task actions on this runtime.';
  end if;

  if target_op = 'create' then
    if coalesce(length(trim(target_title)), 0) = 0 then
      raise check_violation using message = 'A task needs a title.';
    end if;
    insert into public.runtime_agent_task_ops (
      organization_id, runtime_id, board, requested_by, op,
      title, body, assignee, priority, parent_task_id,
      workspace, skills, target_status
    ) values (
      access_row.organization_id, target_runtime_id, target_board, (select auth.uid()), 'create',
      left(trim(target_title), 500), nullif(target_body, ''), effective_assignee,
      greatest(0, least(9, coalesce(target_priority, 0))),
      nullif(trim(target_parent_task_id), ''),
      nullif(target_workspace, ''), nullif(target_skills, ''),
      nullif(trim(target_status), '')
    )
    returning id into new_id;
  else
    if coalesce(length(trim(target_task_id)), 0) = 0 then
      raise check_violation using message = 'This action needs a task id.';
    end if;
    if target_op = 'comment' and coalesce(length(trim(target_note)), 0) = 0 then
      raise check_violation using message = 'A comment needs text.';
    end if;
    if target_op = 'reassign' and coalesce(length(trim(target_assignee)), 0) = 0 then
      raise check_violation using message = 'Reassign needs a profile name.';
    end if;
    insert into public.runtime_agent_task_ops (
      organization_id, runtime_id, board, requested_by, op, target_task_id, note,
      assignee, target_status
    ) values (
      access_row.organization_id, target_runtime_id, target_board, (select auth.uid()), target_op,
      trim(target_task_id), nullif(target_note, ''),
      case when target_op in ('reassign', 'request-review') then nullif(trim(target_assignee), '') end,
      nullif(trim(target_status), '')
    )
    returning id into new_id;
  end if;

  return new_id;
end;
$$;

-- Existing callers remain explicitly on default; they share the same authorization.
create or replace function public.enqueue_agent_task_op(
  target_runtime_id uuid, target_op text, target_title text default null,
  target_body text default null, target_assignee text default null,
  target_priority integer default 0, target_parent_task_id text default null,
  target_task_id text default null, target_note text default null,
  target_status text default null, target_workspace text default null,
  target_skills text default null
) returns uuid language sql security invoker set search_path = '' as $$
  select public.enqueue_scoped_agent_task_op(target_runtime_id,target_op,target_title,
    target_body,target_assignee,target_priority,target_parent_task_id,target_task_id,
    target_note,target_status,target_workspace,target_skills,'default');
$$;
revoke all on function public.enqueue_scoped_agent_task_op(uuid,text,text,text,text,integer,text,text,text,text,text,text,text) from public,anon;
grant execute on function public.enqueue_scoped_agent_task_op(uuid,text,text,text,text,integer,text,text,text,text,text,text,text) to authenticated;
revoke all on function public.enqueue_agent_task_op(uuid,text,text,text,text,integer,text,text,text,text,text,text) from public,anon;
grant execute on function public.enqueue_agent_task_op(uuid,text,text,text,text,integer,text,text,text,text,text,text) to authenticated;
