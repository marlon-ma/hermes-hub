# Agent-to-agent handoff surface — design (edges shipped 2026-08-24)

Status: the dependency-edge surface shipped, but NOT as the Supabase mirror
sketched below — that sketch predates the 2026-08-08 decision that nothing
task-shaped mirrors to Supabase. What shipped instead:

- The CLI question this doc left open is now answered from the pinned source
  (hermes-agent@1be70d6, fetched from NousResearch/hermes-agent): neither
  `kanban list --json` nor `_task_to_dict` serialises links; per-task
  `show --json` carries `parents`/`children`; the full edge set lives only in
  `task_links(parent_id, child_id)` (composite PK — multi-parent is legal).
- `KanbanSync.read_links` reads the whole edge set with one read-only sqlite
  query in the container (the `_running_task_heartbeats` pattern), refreshed
  with each board pass; a failed read keeps the last good edges.
- `KanbanBridge` serves `parents`/`children` ids on every board row and on
  card detail; the Task Center renders "Waiting on: {parent title}" for
  dependency-blocked cards, an "↳ {parent}" chip on subtask cards, a subtask
  count, and a Depends on / Subtasks line in the drawer.

The section below is kept as the original design record; its mirror-table
shape is superseded.

The org-wide board view shipped earlier as part of the Task Center (assignee
filter + unassigned surfacing in `components/task-center.tsx`).

## What handoff actually is here

Per ARCHITECTURE §10: handoff between agents goes **through Kanban plus one
shared artifact directory. Not through memory.** The runtime already has the
mechanism — `task_links` (parent_id → child_id) in the board's SQLite store,
and `BLOCK_LABELS.dependency` ("Waiting on another task") already names the
blocked state in both board components. What is missing is the mirror and the
rendering, not the semantics.

## The mirror: `runtime_agent_task_links`

New worker module `runtime-worker/task_links_sync.py` (hermes_runtime_worker.py
is frozen), same shape as RoutinesSync:

- Read: `kanban show --json <task_id>` is confirmed working on the pinned
  image, but whether it includes links is **unverified**; the cheaper path is
  reading the board store directly the way RoutinesSync reads
  `/opt/data/cron/jobs.json` — `sqlite3` is not in the container, so the
  worker should `docker cp` the `kanban.db` snapshot pattern used by
  `runtime_storage_snapshot.py` (sqlite backup API, read-only) or fall back to
  per-task `kanban show --json`. **Verify on the pilot before building** — this
  is exactly the trap the cron mirror fell into (`--json` that did not exist).
- Table: `runtime_agent_task_links (runtime_id, parent_task_id, child_task_id,
  synced_at)`, unique on the triple, same RLS shape as `runtime_agent_tasks`,
  full-snapshot reconcile via a `sync_runtime_agent_task_links` definer RPC
  gated on `runtime_worker_serves_runtime`.

## Rendering

- Dependency-blocked rows get "Waiting on: {parent title}" (parent title is
  already in the mirror — no new privacy surface; both rows are visible to the
  same caller under the same RLS).
- A parent renders its children as an indented cluster in the Task Center.

## Create-from-hub

Task creation is already runtime-mediated (`/api/tasks` → task-op worker →
`hermes kanban create`). Handing a task to a specific agent = the existing
NewTaskDialog plus an assignee picker fed by manifest slugs (from
`agent_installations` → `agent_versions.manifest->>'slug'`). The Hub never
writes the board directly; that invariant holds.

## Explicitly out of scope for v1

- Cross-agent write paths (agent A editing agent B's card from the Hub).
- WebSocket liveness — the 8s/20s poll plus the Realtime nudge already covers
  the board; the synced-at header communicates mirror staleness.
