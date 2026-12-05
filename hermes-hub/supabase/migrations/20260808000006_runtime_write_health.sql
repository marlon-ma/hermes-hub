-- Runtime write-path health, surfaced to the Dashboard.
--
-- The Kanban board lives in the runtime container and the image's root
-- bootstrap can leave /opt/data/kanban* root-owned, which makes the gateway
-- (uid 10000) fail to write SQLite sidecars. The runtime worker probes the
-- write path each sync pass and records the outcome here; the Hub reads the
-- column to show an actionable message instead of a generic "not available".
-- The reconciler (hermes-runtime-reconciler) repairs the allowlisted paths.

alter table public.runtime_instances
  add column kanban_health text
    check (kanban_health is null or kanban_health in ('ok', 'permission_repair_required')),
  add column kanban_health_checked_at timestamptz;

create policy "workers update runtime write health"
on public.runtime_instances
for update to authenticated
using ((select private.runtime_worker_serves_runtime(id)))
with check ((select private.runtime_worker_serves_runtime(id)));

revoke all on public.runtime_instances from public, anon;
grant select (id, organization_id, user_id, workspace_mode, status, generation,
  deployment_mode, host_ref, container_ref, last_seen_at,
  kanban_health, kanban_health_checked_at)
  on public.runtime_instances to authenticated;
grant update (kanban_health, kanban_health_checked_at)
  on public.runtime_instances to authenticated;
