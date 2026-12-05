-- The worker's finish_task_op writes result/error/created_task_id and clears
-- title/body/note when an op reaches a terminal state, but the original
-- column-level UPDATE grant only covered status/claim fields — so every op
-- finish 403'd and left rows stuck 'running' forever (observed with a
-- dashboard create op, 2026-08-08T22:03Z). RLS already restricts UPDATE to
-- assigned workers ("assigned workers advance task ops"), so a table-level
-- grant to authenticated is safe and future-proof.
grant update on public.runtime_agent_task_ops to authenticated;
