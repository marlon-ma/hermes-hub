-- The board grows real operations: reassign, complete, block, promote, and
-- schedule join create/comment/unblock/archive/specify, and create learns
-- workspace / skills / triage. Each new op is a queued row the worker turns
-- into the matching `hermes kanban` verb, same authorized op pipeline.

alter table public.runtime_agent_task_ops
  drop constraint runtime_agent_task_ops_op_check;

alter table public.runtime_agent_task_ops
  add constraint runtime_agent_task_ops_op_check
  check (op in (
    'create', 'comment', 'unblock', 'archive', 'specify',
    'reassign', 'complete', 'block', 'promote', 'schedule'
  ));

alter table public.runtime_agent_task_ops
  add column workspace text check (workspace is null or length(workspace) <= 512);
alter table public.runtime_agent_task_ops
  add column skills text check (skills is null or length(skills) <= 2000);
alter table public.runtime_agent_task_ops
  add column target_status text check (target_status is null or length(target_status) <= 40);

create or replace function public.enqueue_agent_task_op(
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
  target_skills text default null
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
    'reassign', 'complete', 'block', 'promote', 'schedule'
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
    effective_assignee := coalesce(nullif(trim(target_assignee), ''), access_row.runtime_profile);
    insert into public.runtime_agent_task_ops (
      organization_id, runtime_id, requested_by, op,
      title, body, assignee, priority, parent_task_id,
      workspace, skills, target_status
    ) values (
      access_row.organization_id, target_runtime_id, (select auth.uid()), 'create',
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
      organization_id, runtime_id, requested_by, op, target_task_id, note,
      assignee, target_status
    ) values (
      access_row.organization_id, target_runtime_id, (select auth.uid()), target_op,
      trim(target_task_id), nullif(target_note, ''),
      case when target_op = 'reassign' then nullif(trim(target_assignee), '') end,
      nullif(trim(target_status), '')
    )
    returning id into new_id;
  end if;

  return new_id;
end;
$$;

revoke all on function public.enqueue_agent_task_op(
  uuid, text, text, text, text, integer, text, text, text, text, text, text
) from public, anon;
grant execute on function public.enqueue_agent_task_op(
  uuid, text, text, text, text, integer, text, text, text, text, text, text
) to authenticated;
