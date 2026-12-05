-- ✨ Specify from the Hub: queue the upstream `hermes kanban specify` verb as a
-- task op. The auxiliary LLM inside the runtime rewrites a triage card's body
-- into a full spec and promotes it to todo — auto-refine on demand, through the
-- same authorized, rate-limited op pipeline as comment/unblock/archive.

alter table public.runtime_agent_task_ops
  drop constraint runtime_agent_task_ops_op_check;

alter table public.runtime_agent_task_ops
  add constraint runtime_agent_task_ops_op_check
  check (op in ('create', 'comment', 'unblock', 'archive', 'specify'));

create or replace function public.enqueue_agent_task_op(
  target_runtime_id uuid,
  target_op text,
  target_title text default null,
  target_body text default null,
  target_assignee text default null,
  target_priority integer default 0,
  target_parent_task_id text default null,
  target_task_id text default null,
  target_note text default null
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
  if target_op not in ('create', 'comment', 'unblock', 'archive', 'specify') then
    raise check_violation using message = 'Unknown task operation.';
  end if;

  -- Authorization: the caller must have an enabled workspace bound to this exact
  -- runtime. `runtime_id` is the same column resolveAuthorizedRuntime trusts for
  -- chat routing, so the task path can never target a runtime chat could not.
  select access.* into access_row
  from public.runtime_workspace_access as access
  where access.runtime_id = target_runtime_id
    and access.user_id = (select auth.uid())
    and access.enabled = true
  limit 1;
  if not found then
    raise insufficient_privilege using message = 'You do not have access to that runtime.';
  end if;

  -- A runaway proposer must not be able to flood the board. 50 unclaimed ops on
  -- one runtime is far past any real backlog a person would queue by hand.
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
    -- Default the assignee to the caller's own profile, so a plain "new task"
    -- lands on their Saad rather than unassigned.
    effective_assignee := coalesce(nullif(trim(target_assignee), ''), access_row.runtime_profile);
    insert into public.runtime_agent_task_ops (
      organization_id, runtime_id, requested_by, op,
      title, body, assignee, priority, parent_task_id
    ) values (
      access_row.organization_id, target_runtime_id, (select auth.uid()), 'create',
      left(trim(target_title), 500), nullif(target_body, ''), effective_assignee,
      greatest(0, least(9, coalesce(target_priority, 0))),
      nullif(trim(target_parent_task_id), '')
    )
    returning id into new_id;
  else
    if coalesce(length(trim(target_task_id)), 0) = 0 then
      raise check_violation using message = 'This action needs a task id.';
    end if;
    if target_op = 'comment' and coalesce(length(trim(target_note)), 0) = 0 then
      raise check_violation using message = 'A comment needs text.';
    end if;
    insert into public.runtime_agent_task_ops (
      organization_id, runtime_id, requested_by, op, target_task_id, note
    ) values (
      access_row.organization_id, target_runtime_id, (select auth.uid()), target_op,
      trim(target_task_id), nullif(target_note, '')
    )
    returning id into new_id;
  end if;

  return new_id;
end;
$$;
