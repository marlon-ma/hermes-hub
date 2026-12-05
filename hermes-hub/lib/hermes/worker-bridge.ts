import "server-only";

import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import {
  getTaskRuntimes,
  type KanbanAssignee, type KanbanBoard, type KanbanDetail, type KanbanTask,
} from "@/lib/hermes/kanban";

/**
 * Live reads from the runtime-worker's kanban bridge.
 *
 * 2026-08-08 architecture decision: task content (titles, results, summaries,
 * comments, events, logs) never mirrors to Supabase — it lives in the user's
 * container and is served on demand. The Hub RLS-checks who may see a runtime,
 * then asks this worker (localhost, shared bearer token) to read that
 * container's board/card directly. Supabase keeps only orchestration: the op
 * queue and notification ledger.
 */

const BRIDGE_URL = (process.env.HERMES_WORKER_BRIDGE_URL ?? "http://127.0.0.1:8788").replace(/\/+$/, "");
// Same name the worker serves under (HERMES_HUB_BRIDGE_TOKEN in
// runtime-worker.env); the hub env file carries the same key.
const BRIDGE_TOKEN = process.env.HERMES_HUB_BRIDGE_TOKEN ?? "";

async function bridgeFetch<T>(
  path: string,
  params: Record<string, string>,
): Promise<T | null> {
  if (!BRIDGE_TOKEN) return null;
  try {
    const url = new URL(`${BRIDGE_URL}${path}`);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${BRIDGE_TOKEN}` },
      cache: "no-store",
    });
    if (!response.ok) return null;
    return (await response.json()) as T;
  } catch {
    return null;
  }
}

export type NativeBoardChoice = { slug: string; name: string; runtimeIds: string[] };
/** Discover actual boards without changing the native CLI current pointer. */
export async function getWorkerBoards(identity: DashboardIdentity): Promise<{ available: boolean; boards: NativeBoardChoice[] }> {
  const runtimes = await getTaskRuntimes(identity);
  const parts = await Promise.all(runtimes.map(async (runtime) => {
    const payload = await bridgeFetch<{ boards?: Array<{ slug: string; name: string }> }>("/v1/boards", { runtime_id: runtime.runtimeId });
    if (!Array.isArray(payload?.boards) || payload.boards.some((entry) => !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(entry.slug) || typeof entry.name !== "string")) return null;
    return { runtimeId: runtime.runtimeId, boards: payload.boards };
  }));
  const choices = new Map<string, NativeBoardChoice>();
  for (const part of parts) if (part) for (const entry of part.boards) {
    const existing = choices.get(entry.slug);
    if (existing) existing.runtimeIds.push(part.runtimeId);
    else choices.set(entry.slug, { ...entry, runtimeIds: [part.runtimeId] });
  }
  return { available: runtimes.length === 0 || parts.some(Boolean), boards: [...choices.values()].sort((a, b) => a.slug === "default" ? -1 : b.slug === "default" ? 1 : a.name.localeCompare(b.name)) };
}

/** The whole board for every runtime the caller can see, read live. */
export async function getWorkerBoard(identity: DashboardIdentity, board = "default"): Promise<KanbanBoard> {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(board)) throw new Error("Invalid board");
  const runtimes = await getTaskRuntimes(identity);
  const parts = await Promise.all(runtimes.map(async (runtime) => {
    const payload = await bridgeFetch<{ board?: string; syncedAt?: string | null; tasks?: Array<Record<string, unknown>>; version?: number }>(
      "/v1/board",
      { runtime_id: runtime.runtimeId, board },
    );
    const valid = payload && (payload.board ?? "default") === board
      && Array.isArray(payload.tasks)
      && payload.tasks.every((task) => task.runtimeId === runtime.runtimeId && (task.board ?? "default") === board);
    return valid
      ? { ok: true, runtimeId: runtime.runtimeId, tasks: payload.tasks ?? [], version: payload.version ?? 0, syncedAt: payload.syncedAt ?? null }
      : { ok: false, runtimeId: runtime.runtimeId, tasks: [], version: 0, syncedAt: null };
  }));
  const tasks = parts.flatMap((part) => part.tasks) as unknown as KanbanTask[];
  const versions: Record<string, number> = {};
  for (const part of parts) if (part.ok) versions[board === "default" ? part.runtimeId : `${part.runtimeId}:${board}`] = part.version;
  // "Available" means the worker answered for at least one runtime. A board
  // with runtimes but no answers is the worker being down, and the page must
  // say so rather than render "no tasks" — the two look identical otherwise.
  const answered = parts.filter((part) => part.ok).length;
  const available = runtimes.length === 0 || answered > 0;
  return {
    available,
    message: available ? undefined : "The runtime worker did not answer. It may be restarting.",
    board,
    syncedAt: parts.flatMap((part) => part.syncedAt ? [part.syncedAt] : []).sort()[0] ?? null,
    tasks,
    totalCount: tasks.length,
    archivedCount: tasks.filter((task) => task.status === "archived").length,
    versions,
  };
}

/** Ask the worker to re-read one runtime's board now (after the Hub wrote a
 *  file into its container). Best-effort: the guardian's next pass catches
 *  up regardless. */
export async function refreshWorkerBoard(runtimeId: string, board = "default"): Promise<boolean> {
  if (!BRIDGE_TOKEN || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(board)) return false;
  try {
    const response = await fetch(`${BRIDGE_URL}/v1/refresh`, {
      method: "POST",
      headers: { Authorization: `Bearer ${BRIDGE_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ runtime_id: runtimeId, board }),
      cache: "no-store",
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Long-poll the worker for a board change on one runtime. Resolves with the
 * current version as soon as it passes `since`, or after the worker's own
 * wait cap (about 25s) with the unchanged version; null when the worker is
 * unreachable. The worker holds the wait on a condition variable, not the
 * CLI lock, so many tabs can wait at once.
 */
export async function waitForBoardChange(
  runtimeId: string,
  since: number,
  signal?: AbortSignal,
  board = "default",
): Promise<{ version: number; changed: boolean } | null> {
  if (!BRIDGE_TOKEN) return null;
  try {
    const url = new URL(`${BRIDGE_URL}/v1/changes`);
    url.searchParams.set("runtime_id", runtimeId);
    url.searchParams.set("since", String(since));
    url.searchParams.set("board", board);
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${BRIDGE_TOKEN}` },
      cache: "no-store",
      signal,
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as { board?: string; version?: number; changed?: boolean };
    if ((payload.board ?? "default") !== board) return null;
    return { version: payload.version ?? 0, changed: Boolean(payload.changed) };
  } catch {
    return null;
  }
}

/** One card's full detail, read live from its container. */
export async function getWorkerTaskDetail(
  identity: DashboardIdentity,
  runtimeId: string,
  taskId: string,
  board = "default",
): Promise<KanbanDetail | null> {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(board)) return null;
  const payload = await bridgeFetch<KanbanDetail>("/v1/task", {
    runtime_id: runtimeId,
    task_id: taskId,
    board,
  });
  if (!payload || (payload.board ?? "default") !== board
    || (payload.runtimeId !== undefined && payload.runtimeId !== runtimeId)
    || (payload.taskId !== undefined && payload.taskId !== taskId)) return null;
  return {
    board,
    body: payload.body ?? null,
    nativeStatus: payload.nativeStatus,
    runs: payload.runs ?? [],
    comments: payload.comments ?? [],
    events: payload.events ?? [],
    logTail: payload.logTail ?? null,
    blockKind: payload.blockKind ?? null,
    blockReason: payload.blockReason ?? null,
    parents: payload.parents ?? [],
    children: payload.children ?? [],
  };
}

/** The container's profile roster, for the create/reassign pickers. */
export async function getWorkerAssignees(identity: DashboardIdentity): Promise<KanbanAssignee[]> {
  const runtimes = await getTaskRuntimes(identity);
  const parts = await Promise.all(runtimes.map(async (runtime) => {
    const payload = await bridgeFetch<{ assignees?: KanbanAssignee[] }>(
      "/v1/assignees",
      { runtime_id: runtime.runtimeId },
    );
    return payload?.assignees ?? [];
  }));
  return parts.flat();
}

export type WorkerPresenceStatus = "working" | "idle" | "meeting" | "error";

/**
 * Office presence for a desk, written the way the office adapter writes it
 * (POST /v1/presence → upsert_runtime_agent_presence). The hub calls this
 * when a chat turn runs from the pane beside the office, so the Agents tab
 * shows the desk busy exactly as it did when the office's own dock sent the
 * turn. Presence is decoration: a missing token, a slow worker, or a desk
 * with no hub definition all return false and never throw.
 */
export async function postWorkerPresence(input: {
  runtimeId: string;
  agentId: string;
  status: WorkerPresenceStatus;
  summary?: string;
}): Promise<boolean> {
  if (!BRIDGE_TOKEN) return false;
  try {
    const response = await fetch(`${BRIDGE_URL}/v1/presence`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${BRIDGE_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        runtime_id: input.runtimeId,
        agent_id: input.agentId,
        status: input.status,
        ...(input.summary ? { summary: input.summary } : {}),
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(2_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export type SkillHubResult = {
  name: string;
  identifier: string;
  source: string;
  trustLevel: string;
  description: string;
};

/** The sources `hermes skills search --source` accepts (upstream 29112be). */
export const SKILL_HUB_SOURCES = [
  "all", "official", "skills-sh", "well-known", "github", "clawhub", "lobehub", "browse-sh",
  "nvidia", "openai", "anthropic", "huggingface", "voltagent", "gstack", "minimax",
] as const;
export type SkillHubSource = (typeof SKILL_HUB_SOURCES)[number];

/**
 * Search the open-source Skills Hub from inside the runtime (`hermes skills
 * search --json`): the official openai/anthropic skill repos, skills.sh,
 * ClawHub, LobeHub, browse.sh, and the GitHub taps. Live query, ~5–10 s.
 */
export async function searchWorkerSkills(input: {
  runtimeId: string;
  query: string;
  source?: SkillHubSource;
  limit?: number;
}): Promise<SkillHubResult[] | null> {
  if (!BRIDGE_TOKEN) return null;
  try {
    const url = new URL(`${BRIDGE_URL}/v1/skills/search`);
    url.searchParams.set("runtime_id", input.runtimeId);
    url.searchParams.set("q", input.query);
    url.searchParams.set("source", input.source ?? "all");
    url.searchParams.set("limit", String(input.limit ?? 12));
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${BRIDGE_TOKEN}` },
      cache: "no-store",
      signal: AbortSignal.timeout(95_000),
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as { results?: SkillHubResult[] };
    return Array.isArray(payload.results) ? payload.results : [];
  } catch {
    return null;
  }
}
