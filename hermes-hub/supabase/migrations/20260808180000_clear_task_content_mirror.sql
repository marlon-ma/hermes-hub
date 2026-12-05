-- 2026-08-08 architecture decision: task content (titles, results, summaries,
-- comments, events, logs) never mirrors to Supabase — it lives in the user's
-- container and the Hub reads it live through the runtime-worker bridge.
-- Clear what the old mirror accumulated (task rows cascade to runs/comments/
-- events; the assignee roster was a mirror too) and purge the transient task
-- content from completed ops. Tables stay, empty, for rollback.

delete from public.runtime_agent_tasks;
delete from public.runtime_kanban_assignees;

-- The op queue is orchestration, not storage: completed ops get their task
-- content cleared. Relax the shape check so a finished create op may drop its
-- title (it was only ever the transient instruction to create the card).
alter table public.runtime_agent_task_ops
  drop constraint task_op_shape;

alter table public.runtime_agent_task_ops
  add constraint task_op_shape check (
    (op = 'create' and (
      (title is not null and target_task_id is null)
      or (status in ('done', 'failed') and title is null)
    ))
    or (op <> 'create' and target_task_id is not null and title is null)
  );

update public.runtime_agent_task_ops
set title = null,
    body = null,
    note = null
where status in ('done', 'failed');
