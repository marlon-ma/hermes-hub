-- The runtime worker's kanban bridge now serves GET /v1/usage to the office
-- adapter: per-day cost/token aggregates read straight from
-- model_usage_rollups, so the office spend chart shows the same numbers the
-- hub dashboard does. The worker writes those rows through a definer RPC but
-- had no select policy — its credentialed read returned nothing under RLS.
-- Scope mirrors every other worker read: only rows for runtimes this worker
-- actually serves (private.runtime_worker_serves_runtime), which keeps one
-- worker from reading another fleet's spend.

create policy "runtime workers view served runtime model usage"
on public.model_usage_rollups
for select to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)));
