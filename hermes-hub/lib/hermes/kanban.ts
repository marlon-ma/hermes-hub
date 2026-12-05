import "server-only";

import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import {
  KANBAN_BLOCK_KINDS, KANBAN_STATUSES,
  type KanbanBlockKind, type KanbanBoard, type KanbanStatus, type KanbanTask, type TaskRuntime,
} from "@/lib/hermes/kanban-types";
import { hasSupabaseConfig } from "@/lib/supabase/config";
import { createClient } from "@/lib/supabase/server";
import type { KanbanAssignee, KanbanDetail } from "@/lib/hermes/kanban-types";

// Re-export the client-safe surface so server code keeps importing it from here.
export * from "@/lib/hermes/kanban-types";

/**
 * Agent task history, mirrored from the Hermes Kanban board.
 *
 * Kanban is a durable SQLite board inside each runtime home and is the only
 * place agent execution is recorded — `public.agent_runs` has never received an
 * INSERT and its foreign keys point at legacy tables. The board is already
 * running in production (`kanban.dispatch_in_gateway: true`, 60s dispatcher,
 * verified on the pilot 2026-08-06); nothing was reading it.
 *
 * The Hub does not read it directly. `/api/plugins/kanban/board` returns 404 on
 * a headless runtime because the Kanban HTTP API ships with the desktop app, so
 * `runtime-worker` — which already has docker access — runs
 * `hermes kanban list --json` on its poll loop and upserts through
 * `sync_runtime_agent_tasks`. This reads the mirror.
 *
 * Field coverage is bounded by the CLI's serialiser: `_task_to_dict` omits
 * `consecutive_failures`, `last_failure_error`, `last_heartbeat_at`, and
 * `block_kind`. The runs sync fills them from a richer source — `kanban show
 * --json`, whose event stream carries the block's kind and reason — so a
 * blocked card can say *why* rather than only *that*.
 */

const EMPTY: KanbanBoard = { available: false, syncedAt: null, tasks: [] };

type TaskRow = {
  assignee: string | null;
  attachments: unknown;
  block_kind: string | null;
  block_reason: string | null;
  completed_at: string | null;
  consecutive_failures: number | null;
  last_failure_error: string | null;
  last_heartbeat_at: string | null;
  priority: number | null;
  result: string | null;
  runtime_id: string;
  session_id: string | null;
  started_at: string | null;
  status: string;
  native_status?: string;
  synced_at: string | null;
  task_created_at: string | null;
  task_id: string;
  title: string;
};

function toTask(row: TaskRow): KanbanTask | null {
  if (typeof row.status !== "string" || !row.status.trim()) return null;
  return {
    assignee: row.assignee,
    attachments: Array.isArray(row.attachments)
      ? (row.attachments as unknown as {
          name?: unknown;
          size?: unknown;
          modified_at?: unknown;
        }[]).flatMap((entry) => {
          const name = typeof entry?.name === "string" ? entry.name : null;
          if (!name) return [];
          const size = typeof entry.size === "number" ? entry.size : 0;
          const modifiedAt = typeof entry.modified_at === "number"
            ? new Date(entry.modified_at * 1000).toISOString()
            : null;
          return [{ name, size, modifiedAt }];
        })
      : [],
    blockKind: row.block_kind && KANBAN_BLOCK_KINDS.has(row.block_kind as KanbanBlockKind)
      ? (row.block_kind as KanbanBlockKind)
      : null,
    blockReason: row.block_reason,
    completedAt: row.completed_at,
    consecutiveFailures: row.consecutive_failures ?? 0,
    createdAt: row.task_created_at,
    id: row.task_id,
    lastFailureError: row.last_failure_error,
    lastHeartbeatAt: row.last_heartbeat_at,
    priority: row.priority ?? 0,
    result: row.result,
    runtimeId: row.runtime_id,
    sessionId: typeof row.session_id === "string" && row.session_id ? row.session_id : null,
    startedAt: row.started_at,
    status: KANBAN_STATUSES.has(row.status as KanbanStatus) ? row.status as KanbanStatus : "unknown",
    nativeStatus: row.native_status ?? row.status,
    syncedAt: row.synced_at,
    title: row.title,
  };
}

/**
 * Never throws. A board is supporting information on an agent page; a missing
 * mirror must not take the page down.
 */
export async function getAgentTaskBoard(
  identity: DashboardIdentity,
  options: { includeArchived?: boolean; offset?: number; limit?: number } = {},
): Promise<KanbanBoard> {
  if (!hasSupabaseConfig) return EMPTY;
  try {
    const supabase = await createClient();
    // Fetch one extra row so hasMore is exact without a second count query.
    const limit = Math.max(1, Math.min(options.limit ?? 200, 500));
    const offset = Math.max(0, options.offset ?? 0);
    let query = supabase
      .from("runtime_agent_tasks")
      .select(
        "task_id,runtime_id,assignee,title,status,block_kind,block_reason,priority,consecutive_failures," +
        "last_failure_error,result,attachments,session_id,task_created_at,started_at,completed_at," +
        "last_heartbeat_at,synced_at",
      )
      .eq("organization_id", identity.organizationId)
      .order("task_created_at", { ascending: false })
      .range(offset, offset + limit);
    if (!options.includeArchived) query = query.neq("status", "archived");
    const { data, error } = await query;
    if (error) {
      return { ...EMPTY, message: "The task board is not available yet." };
    }
    // The table postdates the generated Supabase types, so the client infers an
    // error shape for the select. Cast through unknown until types regenerate.
    const rows = (data ?? []) as unknown as TaskRow[];
    const hasMore = rows.length > limit;
    const tasks = rows.slice(0, limit).flatMap((row) => {
      const task = toTask(row);
      return task ? [task] : [];
    });

    // Full mirror counts, so the page can say "there's more than what you see"
    // instead of silently capping at 200. Both are head-only, cheap reads.
    const [activeCount, archivedCount] = await Promise.all([
      supabase
        .from("runtime_agent_tasks")
        .select("task_id", { count: "exact", head: true })
        .eq("organization_id", identity.organizationId)
        .neq("status", "archived"),
      supabase
        .from("runtime_agent_tasks")
        .select("task_id", { count: "exact", head: true })
        .eq("organization_id", identity.organizationId)
        .eq("status", "archived"),
    ]);

    // Execution attempts ride in a sibling mirror; a missing runs table (older
    // deploy) must not cost the board, hence the separate guarded read.
    if (tasks.length > 0) {
      const { data: runData } = await supabase
        .from("runtime_agent_task_runs")
        .select("task_id,runtime_id,run_ref,status,outcome,error,summary,started_at,finished_at")
        .eq("organization_id", identity.organizationId)
        .in("task_id", tasks.map((task) => task.id))
        .order("run_ref", { ascending: false })
        .limit(400);
      const runRows = (runData ?? []) as unknown as Array<Record<string, unknown>>;
      const byTask = new Map<string, KanbanTask>(
        tasks.map((task) => [`${task.runtimeId}:${task.id}`, task]),
      );
      for (const row of runRows) {
        const task = byTask.get(`${String(row.runtime_id)}:${String(row.task_id)}`);
        if (!task || typeof row.run_ref !== "number") continue;
        (task.runs ??= []).push({
          runRef: row.run_ref,
          status: String(row.status ?? "unknown"),
          outcome: typeof row.outcome === "string" ? row.outcome : null,
          error: typeof row.error === "string" ? row.error : null,
          summary: typeof row.summary === "string" ? row.summary : null,
          startedAt: typeof row.started_at === "string" ? row.started_at : null,
          finishedAt: typeof row.finished_at === "string" ? row.finished_at : null,
        });
      }
    }

    return {
      available: true,
      archivedCount: archivedCount.count ?? 0,
      hasMore,
      syncedAt: rows[0]?.synced_at ?? null,
      tasks,
      totalCount: activeCount.count ?? tasks.length,
    };
  } catch {
    return { ...EMPTY, message: "The task board is not available yet." };
  }
}

/**
 * The workspaces a person can hand a task to. Same source of truth as chat
 * routing (`runtime_workspace_access`, RLS-scoped to the caller), so a task can
 * only target a runtime the caller could already talk to. The default workspace
 * sorts first — that is where a plain "new task" lands.
 */
export async function getTaskRuntimes(identity: DashboardIdentity): Promise<TaskRuntime[]> {
  if (!hasSupabaseConfig) return [];
  try {
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("runtime_workspace_access")
      .select("runtime_id,workspace_mode,display_name,is_default")
      .eq("organization_id", identity.organizationId)
      .eq("enabled", true);
    if (error || !data) return [];
    const runtimes = data.flatMap((row) => {
      const runtimeId = typeof row.runtime_id === "string" ? row.runtime_id : null;
      const mode = row.workspace_mode === "company" || row.workspace_mode === "personal"
        ? row.workspace_mode
        : null;
      if (!runtimeId || !mode) return [];
      return [{
        runtimeId,
        displayName: typeof row.display_name === "string" ? row.display_name : mode,
        workspaceMode: mode,
        isDefault: row.is_default === true,
      }];
    });
    // Personal (My Saad) wins ties so a user without a DB default still gets
    // their own board first (2026-08-08 product decision).
    return runtimes.sort(
      (left, right) =>
        (Number(right.isDefault) - Number(left.isDefault))
        || (left.workspaceMode === "personal" ? -1 : 1),
    );
  } catch {
    return [];
  }
}

/**
 * Kanban write-path health for the caller's personal runtime. The worker
 * probes the runtime's kanban directory each sync pass and records one of
 * 'ok' / 'permission_repair_required' on runtime_instances; the Tasks page
 * shows an actionable message instead of a generic "not available" when the
 * board cannot be written (root-owned files from the image bootstrap).
 */
export async function getPersonalRuntimeWriteHealth(
  identity: DashboardIdentity,
): Promise<string | null> {
  if (!hasSupabaseConfig) return null;
  try {
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("runtime_instances")
      .select("kanban_health")
      .eq("organization_id", identity.organizationId)
      .eq("user_id", identity.userId)
      .eq("workspace_mode", "personal")
      .maybeSingle();
    if (error || !data) return null;
    const health = (data as unknown as { kanban_health: string | null }).kanban_health;
    return health === "ok" || health === "permission_repair_required" ? health : null;
  } catch {
    return null;
  }
}

type RunRow = {
  run_ref: number;
  status: string | null;
  outcome: string | null;
  error: string | null;
  summary: string | null;
  metadata: Record<string, unknown> | null;
  started_at: string | null;
  finished_at: string | null;
};

/**
 * The drawer's full detail for one card: run history, the comment thread, the
 * event stream, and (for a live company card) the worker-log tail. RLS scopes
 * every read to the caller's organization, the same way the board is.
 */
export async function getTaskDetail(
  identity: DashboardIdentity,
  runtimeId: string,
  taskId: string,
): Promise<KanbanDetail | null> {
  if (!hasSupabaseConfig) return null;
  try {
    const supabase = await createClient();
    const [runs, comments, events, taskRow] = await Promise.all([
      supabase
        .from("runtime_agent_task_runs")
        .select("run_ref,status,outcome,error,summary,metadata,started_at,finished_at")
        .eq("organization_id", identity.organizationId)
        .eq("runtime_id", runtimeId)
        .eq("task_id", taskId)
        .order("run_ref", { ascending: false })
        .limit(100),
      supabase
        .from("runtime_agent_task_comments")
        .select("author,body,created_at")
        .eq("organization_id", identity.organizationId)
        .eq("runtime_id", runtimeId)
        .eq("task_id", taskId)
        .order("created_at", { ascending: true })
        .limit(200),
      supabase
        .from("runtime_agent_task_events")
        .select("kind,payload,run_id,created_at")
        .eq("organization_id", identity.organizationId)
        .eq("runtime_id", runtimeId)
        .eq("task_id", taskId)
        .order("created_at", { ascending: true })
        .limit(300),
      supabase
        .from("runtime_agent_tasks")
        .select("log_tail")
        .eq("organization_id", identity.organizationId)
        .eq("runtime_id", runtimeId)
        .eq("task_id", taskId)
        .maybeSingle(),
    ]);
    if (runs.error && comments.error && events.error && taskRow.error) return null;
    const runRows = (runs.data ?? []) as unknown as RunRow[];
    const commentRows = (comments.data ?? []) as unknown as Array<{
      author: string | null; body: string; created_at: string | null;
    }>;
    const eventRows = (events.data ?? []) as unknown as Array<{
      kind: string; payload: Record<string, unknown> | null; run_id: number | null; created_at: string | null;
    }>;
    const task = taskRow.data as unknown as { log_tail: string | null } | null;
    return {
      runs: runRows.map((row) => ({
        runRef: row.run_ref,
        status: row.status ?? "unknown",
        outcome: row.outcome,
        error: row.error,
        summary: row.summary,
        metadata: row.metadata,
        startedAt: row.started_at,
        finishedAt: row.finished_at,
      })),
      comments: commentRows.map((row) => ({
        author: row.author,
        body: row.body,
        createdAt: row.created_at,
      })),
      events: eventRows.map((row) => ({
        kind: row.kind,
        payload: row.payload ?? undefined,
        runId: row.run_id,
        createdAt: row.created_at,
      })),
      logTail: task?.log_tail ?? null,
    };
  } catch {
    return null;
  }
}

type AssigneeRow = {
  runtime_id: string;
  name: string;
  counts: Record<string, number> | null;
};

/** The profiles each runtime can dispatch to, for the create/reassign pickers. */
export async function getAssignees(
  identity: DashboardIdentity,
): Promise<KanbanAssignee[]> {
  if (!hasSupabaseConfig) return [];
  try {
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("runtime_kanban_assignees")
      .select("runtime_id,name,counts")
      .eq("organization_id", identity.organizationId)
      .order("name", { ascending: true });
    if (error || !data) return [];
    const rows = data as unknown as AssigneeRow[];
    return rows.map((row) => ({
      runtimeId: row.runtime_id,
      name: row.name,
      counts: row.counts ?? {},
    }));
  } catch {
    return [];
  }
}
