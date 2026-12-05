-- 20260808120100 redefined enqueue_agent_task_op with three new parameters,
-- but `create or replace` only replaces a function with the SAME signature.
-- The old 9-argument form survived as an overload, so PostgREST's named-arg
-- RPC calls could not choose a candidate and every task create/action failed
-- with "Could not choose the best candidate function between …" (observed
-- 2026-08-08 on /tasks). Drop the legacy signature; the 12-argument form is
-- the only one the Hub and worker call.

drop function public.enqueue_agent_task_op(
  uuid, text, text, text, text, integer, text, text, text
);
