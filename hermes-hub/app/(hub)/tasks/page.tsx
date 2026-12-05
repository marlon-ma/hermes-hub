import { connection } from "next/server";
import { TaskCenter } from "@/components/task-center";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import {
  getPersonalRuntimeWriteHealth,
  getTaskRuntimes,
  type KanbanBoard,
  type TaskRuntime,
} from "@/lib/hermes/kanban";
import { getWorkerBoard } from "@/lib/hermes/worker-bridge";
import { previewMode } from "@/lib/hermes/preview";
import { previewAgentTasks } from "@/lib/hermes/preview-fixtures";

/**
 * Durable agent work, in one place. Tasks live on the runtime's Kanban board and
 * are worked by its own dispatcher; this page creates them, watches them, and
 * unblocks them. The board is mirrored into Supabase (read) and written back
 * through a worker-run `hermes kanban` call (create/comment/unblock/archive).
 */
export default async function TasksPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await connection();
  const params = await searchParams;
  const boardScope = params.board === undefined ? "default" : typeof params.board === "string" ? params.board : "";
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(boardScope)) return <p role="alert">Invalid board.</p>;
  if (previewMode) {
    const runtimeId = "00000000-0000-4000-8000-0000000000a1";
    const board: KanbanBoard = {
      board: boardScope,
      available: true,
      syncedAt: new Date().toISOString(),
      tasks: previewAgentTasks("saad").map((task) => ({ ...task, board: boardScope })),
    };
    const runtimes: TaskRuntime[] = [
      { runtimeId, displayName: "My Saad", workspaceMode: "personal", isDefault: true },
      { runtimeId: "00000000-0000-4000-8000-0000000000b2", displayName: "Company", workspaceMode: "company", isDefault: false },
    ];
    return <TaskCenter key={`${boardScope}:${typeof params.runtime === "string" ? params.runtime : ""}:${typeof params.task === "string" ? params.task : ""}`} initialBoard={board} initialRuntimes={runtimes} kanbanHealth={null} initialShowArchived={params.includeArchived === "1"} initialFocusTaskId={typeof params.task === "string" ? params.task : null} initialFocusRuntimeId={typeof params.runtime === "string" ? params.runtime : null} />;
  }

  const identity = await requireDashboardIdentity();
  const includeArchived = params.includeArchived === "1";
  // ?task=<id> is the office bridge's hub:open-task deep link (Task 3.3).
  const focusTaskId = typeof params.task === "string" && params.task ? params.task : null;
  // Read the first paint from the same live worker bridge the client polls, not
  // the Supabase mirror — the mirror stopped carrying task content on
  // 2026-08-08, so SSR off it renders an empty board until the first poll. If
  // the bridge is unreachable, render the board as unavailable (the client
  // says so and keeps polling) rather than failing the page or, worse,
  // passing off "worker down" as "no tasks".
  const [board, runtimes, kanbanHealth] = await Promise.all([
    getWorkerBoard(identity, boardScope)
      .then((live) => (includeArchived
        ? live
        : { ...live, tasks: live.tasks.filter((task) => task.status !== "archived") }))
      .catch((): KanbanBoard => ({
        board: boardScope,
        available: false,
        message: "The runtime worker did not answer. It may be restarting.",
        syncedAt: null,
        tasks: [],
      })),
    getTaskRuntimes(identity),
    getPersonalRuntimeWriteHealth(identity),
  ]);
  return (
    <TaskCenter
      key={`${boardScope}:${typeof params.runtime === "string" ? params.runtime : ""}:${typeof params.task === "string" ? params.task : ""}`}
      initialBoard={board}
      initialRuntimes={runtimes}
      kanbanHealth={kanbanHealth}
      initialShowArchived={includeArchived}
      initialFocusTaskId={focusTaskId}
      initialFocusRuntimeId={typeof params.runtime === "string" ? params.runtime : null}
    />
  );
}
