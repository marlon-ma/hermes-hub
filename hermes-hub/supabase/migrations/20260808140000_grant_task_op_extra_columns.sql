-- 20260808120100 added workspace/skills/target_status to runtime_agent_task_ops
-- but never extended the column-level SELECT grant, so the worker's claim
-- SELECT 403'd every pass and no dashboard op (unblock/archive/reassign/…)
-- could be claimed (observed 20260808T1757Z: task_op_claim_failed status=403
-- repeating). The worker only reads these columns; writes stay on the
-- existing update grant.

grant select (workspace, skills, target_status)
on public.runtime_agent_task_ops to authenticated;
