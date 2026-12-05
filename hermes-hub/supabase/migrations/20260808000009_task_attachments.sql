-- Mirror kanban task attachments into the Hub.
--
-- Agents attach report files to cards (kanban attachments land under
-- /opt/data/kanban/attachments/<task_id>/). The worker lists them per task
-- and writes this column; the Tasks drawer renders the files so "produced a
-- report" actually shows the report.

alter table public.runtime_agent_tasks
  add column attachments jsonb not null default '[]'::jsonb
    check (jsonb_typeof(attachments) = 'array');

create or replace function public.sync_runtime_task_attachments(
  target_runtime_id uuid,
  target_task_id text,
  target_attachments jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not (select private.runtime_worker_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This worker does not serve that runtime.';
  end if;
  if jsonb_typeof(target_attachments) <> 'array' then
    raise check_violation using message = 'Attachments must be a JSON array.';
  end if;
  if jsonb_array_length(target_attachments) > 100 then
    raise check_violation using message = 'Too many attachments.';
  end if;

  update public.runtime_agent_tasks
  set attachments = target_attachments,
      synced_at = now()
  where runtime_id = target_runtime_id
    and task_id = target_task_id;
end;
$$;

revoke all on function public.sync_runtime_task_attachments(uuid, text, jsonb)
  from public, anon;
grant execute on function public.sync_runtime_task_attachments(uuid, text, jsonb)
  to authenticated;

grant select (attachments) on public.runtime_agent_tasks to authenticated;
