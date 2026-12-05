-- Fix: the worker could not claim a task op.
--
-- 20260807004213 granted UPDATE on `claimed_by` but not SELECT. The worker's
-- atomic claim is `UPDATE … WHERE claimed_by IS NULL`, and evaluating that WHERE
-- needs SELECT on the column — so every claim failed with 42501 (surfaced as a
-- PostgREST 403), and because the claim raised, it crash-looped the whole worker
-- loop on the pilot until this grant was added. (This mirrors the CLAUDE.md
-- lesson: `authenticated` is column-level, and a WHERE/RETURNING needs SELECT on
-- every column it touches.) Idempotent — the column simply joins the read grant.
grant select (claimed_by) on public.runtime_agent_task_ops to authenticated;
