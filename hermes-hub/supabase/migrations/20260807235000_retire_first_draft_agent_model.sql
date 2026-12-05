-- Migration 42: retire the first-draft agent model.
--
-- Nine tables from the original schema draft that nothing writes anymore (all
-- verified zero live rows in production on 2026-08-07, and a repo-wide grep
-- found no remaining code writers — only 404-tolerant worker claim paths and
-- comments). Five of them were writable by any authenticated user, they anchor
-- ~15 advisor findings, and "agents" makes the schema lie about what the
-- product calls an agent. Each drop below records where the concept went;
-- resurrect from git history if ever needed.
--
-- "tasks" is the tenth table on the original kill list, but its drop is
-- DELIBERATELY NOT in this file — see 20260807236000. Everything else here
-- (including detaching approvals.task_id below) was verified to have zero
-- remaining code WRITERS, but the pre-this-sweep Hub's /api/system/status
-- route still READS public.tasks (fixed in this tree, not yet deployed).
-- Dropping "tasks" in the same migration as the rest would race the Hub
-- deploy: this migration set is applied ahead of the Hub build that removes
-- that read (deploy/release.sh's ledger-parity gate requires it), so an old,
-- still-running Hub would 500 that read the instant this file applied if
-- "tasks" went with it. Splitting it into its own, deliberately-deferred,
-- deploy-anytime-safe migration resolves that for real. See S9 in the
-- 20260807 integration review and docs/DEPLOYMENT_HANDOFF.md's release
-- runbook for the exact sequencing.
--
-- Safety notes verified before writing this file:
--   * No function in public/private references any dropped table.
--   * No view exists in public. No dropped table is in the realtime publication.
--   * hermes_runtime_worker.py claim paths for runtime_connection_jobs and
--     company_integration_jobs swallow HTTP 404 (claim_connection /
--     claim_company_integration), so a deployed worker keeps running after the
--     drop.
--   * The only inbound FKs from surviving tables are approvals.task_id,
--     approvals.agent_id and browser_sessions.agent_run_id — the constraints
--     are dropped here (columns stay, always-null, documented) so the drops
--     need no cascade. Detaching the FK and nulling the column is safe
--     immediately (nothing needs "tasks" to still exist for that); only the
--     table drop itself needs to wait.

-- ---------------------------------------------------------------------------
-- 1. Detach surviving tables from the kill list (constraints only; columns
--    stay to avoid breaking generated types and compiled routes in the same
--    deploy — they are null for every row and documented as legacy).
-- ---------------------------------------------------------------------------

alter table public.approvals drop constraint if exists approvals_task_id_fkey;
alter table public.approvals drop constraint if exists approvals_agent_id_fkey;
-- Dropping the FK leaves both columns writable with dangling values (any
-- surviving row already references a table this migration drops below, so
-- it can never resolve). Null them out and make that the only legal value
-- going forward — a write that tries to smuggle a real id back in now fails
-- loudly at the constraint instead of silently dangling again.
update public.approvals set task_id = null where task_id is not null;
update public.approvals set agent_id = null where agent_id is not null;
alter table public.approvals add constraint approvals_task_id_null_chk check (task_id is null);
alter table public.approvals add constraint approvals_agent_id_null_chk check (agent_id is null);
comment on column public.approvals.task_id is
  'Legacy first-draft reference (public.tasks, retired 2026-08-07; table drop deferred to 20260807236000 — see that file''s header). Always null (CHECK-enforced); kept only so existing types/rows survive. Do not write.';
comment on column public.approvals.agent_id is
  'Legacy first-draft reference (public.agents, dropped 2026-08-07). Always null (CHECK-enforced); kept only so existing types/rows survive. Do not write.';

-- "tasks" itself survives this migration (its drop is deferred to
-- 20260807236000), so its FK into the kill list has to be detached here or
-- `drop table agents` below fails with 2BP01 — the dependent constraint is
-- reason enough for Postgres to refuse, even though both tables are empty.
-- The column stays; 20260807236000 takes the whole table shortly after.
alter table public.tasks drop constraint if exists tasks_agent_id_fkey;

alter table public.browser_sessions drop constraint if exists browser_sessions_agent_run_id_fkey;
update public.browser_sessions set agent_run_id = null where agent_run_id is not null;
alter table public.browser_sessions add constraint browser_sessions_agent_run_id_null_chk check (agent_run_id is null);
comment on column public.browser_sessions.agent_run_id is
  'Legacy first-draft reference (public.agent_runs, dropped 2026-08-07). Always null (CHECK-enforced); kept only so existing types/rows survive. Do not write.';

-- ---------------------------------------------------------------------------
-- 2. The kill list, children first.
-- ---------------------------------------------------------------------------

-- Workspace-session draft: the Library / shared-artifact concept (ARCHITECTURE
-- §10) lands in the container filesystem + Kanban attachments, not these tables.
drop table if exists public.agent_workspace_artifacts;
drop table if exists public.agent_workspace_sessions;

-- First-draft delegation/run ledger: superseded by agent_definitions /
-- agent_installations and by runtime_agent_tasks (+ runtime_agent_task_runs) —
-- see the 20260806191006 migration header.
drop table if exists public.agent_delegations;
drop table if exists public.agent_runs;

-- First-draft "tasks": the product's tasks are the container Kanban, mirrored
-- into runtime_agent_tasks. This table was never WRITTEN, but it is still
-- READ by the pre-this-sweep Hub's /api/system/status route — the drop
-- itself is deferred to 20260807236000 (deploy-anytime-safe; apply only
-- after the Hub build that removes that read is confirmed live). Detaching
-- approvals.task_id above does not require the table to still exist, so that
-- part is safe here.

-- First-draft "agents": what an agent IS became agent_definitions (catalog) +
-- agent_installations (instance) + runtime_instances (where it runs).
drop table if exists public.agents;

-- First-draft connector registry: personal connectors live in the loopback
-- broker (runtime-worker/connection_broker.py), company connectors in
-- company_integrations.
drop table if exists public.tool_connections;

-- Event mirror retired by 20260806170217 (stop persisting job plaintext):
-- job output never touches Supabase; the SSE stream serves the browser live.
drop table if exists public.runtime_job_events;

-- Personal-connection ops moved to the loopback broker; the queue drained and
-- was comment-retired. Worker claim path is 404-tolerant.
drop table if exists public.runtime_connection_jobs;

-- Company-integration ops moved to company_config_jobs + the health trigger
-- path; already comment-retired. Worker claim path is 404-tolerant.
drop table if exists public.company_integration_jobs;

-- ---------------------------------------------------------------------------
-- 3. Decide-and-document: computer companion tables stay, dormant.
--    A real RPC surface exists (create_computer_enrollment,
--    revoke_computer_device via app/api/computers/[deviceId]/route.ts) and
--    dropping them would break compiled routes.
-- ---------------------------------------------------------------------------

comment on table public.computer_devices is
  'Dormant: companion app not shipped. Delete together with the /api/computers routes if the companion is cancelled by 2026-10.';
comment on table public.computer_jobs is
  'Dormant: companion app not shipped. Delete together with the /api/computers routes if the companion is cancelled by 2026-10.';
comment on table public.computer_job_events is
  'Dormant: companion app not shipped. Delete together with the /api/computers routes if the companion is cancelled by 2026-10.';

-- Keep (live): approvals (browser gate + one-tap loop write it),
-- model_connections (connections page reads, /api/model-connections upserts),
-- and all company_brain/learning tables (Company Brain roadmap, not debt).

-- ---------------------------------------------------------------------------
-- 4. Advisor debris on survivors + stop the debris regrowing.
-- ---------------------------------------------------------------------------

-- Exact duplicate of platform_identities_user_provider_key (advisor:
-- duplicate_index).
drop index if exists public.platform_identities_user_provider_idx;

-- anon could create FKs pointing at our tables (REFERENCES) on every public
-- table — no anonymous surface needs that, and default privileges kept
-- re-granting it to each new table.
do $$
declare
  t record;
begin
  for t in select tablename from pg_tables where schemaname = 'public' loop
    execute format('revoke references on table public.%I from anon', t.tablename);
  end loop;
end;
$$;

alter default privileges in schema public revoke all on tables from anon;
