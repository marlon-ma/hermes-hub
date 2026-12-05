-- The mirror's result cap was born at 2000 (20260806191006) but everything
-- downstream of the owner's visibility decision writes up to 8000:
-- sync_runtime_agent_tasks does left(result, 8000) (20260807050000/060000)
-- and the worker caps client-side at 8000 to match. First personal card with
-- a result over 2000 chars hit 23514 on every sync pass
-- (kanban_sync_failed status=400, found 2026-08-07 post-deploy).
--
-- Align the constraint with the writers. 8000 is the documented bound in the
-- 060000 migration comment ("bounded result (8000 chars, same as company
-- cards)") — the check just never caught up.

alter table public.runtime_agent_tasks
  drop constraint runtime_agent_tasks_result_check;

alter table public.runtime_agent_tasks
  add constraint runtime_agent_tasks_result_check
  check (result is null or length(result) <= 8000);
