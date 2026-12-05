import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { getTaskRuntimes } from "@/lib/hermes/kanban";
import { previewMode } from "@/lib/hermes/preview";
import { previewAgentTasks } from "@/lib/hermes/preview-fixtures";
import { getWorkerBoard } from "@/lib/hermes/worker-bridge";
import { createClient } from "@/lib/supabase/server";

/**
 * The live board, polled by the client while the page is open. Read live from
 * each runtime's container through the worker bridge; no task content lives in
 * Supabase (2026-08-08 architecture decision).
 */
export async function GET(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    const params = new URL(request.url).searchParams;
    const boardScope = params.get("board") ?? "default";
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(boardScope)) return NextResponse.json({ error: "Invalid board." }, { status: 400 });
    const includeArchived = params.get("includeArchived") === "1";
    const offset = Number(params.get("offset") ?? "0");
    const limit = Number(params.get("limit") ?? "200");
    // Local UI preview: the page seeded fixtures, and the first poll must not
    // replace them with an empty board from a bridge that is not there.
    const [board, runtimes] = previewMode
      ? [
        {
          available: true, syncedAt: new Date().toISOString(),
          tasks: previewAgentTasks("saad").map((task) => ({ ...task, board: boardScope })), board: boardScope, totalCount: 0, archivedCount: 0,
        },
        [{ runtimeId: "00000000-0000-4000-8000-0000000000a1", displayName: "My Saad", workspaceMode: "personal" as const, isDefault: true }],
      ]
      : await Promise.all([
        getWorkerBoard(identity, boardScope),
        getTaskRuntimes(identity),
      ]);
    // Server-side pagination window over the live board: the bridge returns
    // everything, the client asks for 200 at a time and scrolls for more.
    if (!includeArchived) {
      board.tasks = board.tasks.filter((task) => task.status !== "archived");
    }
    const start = Number.isFinite(offset) && offset > 0 ? Math.trunc(offset) : 0;
    const size = Number.isFinite(limit) && limit > 0 ? Math.min(2000, Math.trunc(limit)) : 200;
    const visible = board.tasks.length;
    board.tasks = board.tasks.slice(start, start + size);
    board.totalCount = visible;
    board.hasMore = start + size < visible;
    return NextResponse.json({ board, runtimes });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "The board is not available." }, { status: 502 });
  }
}

/**
 * Create a Kanban task from the dashboard.
 *
 * The row lands in `runtime_agent_task_ops` via `enqueue_agent_task_op`, which
 * re-checks (SECURITY DEFINER) that the caller owns `runtimeId`. The runtime
 * worker then runs `hermes kanban create` in the container and the runtime's own
 * dispatcher works the task — the Hub never holds a connection open. Returns the
 * op id (202); the new task appears on the board once the worker has run it.
 */
export async function POST(request: Request) {
  try {
    const identityPromise = requireDashboardIdentity();
    const bodyPromise = request.json() as Promise<Record<string, unknown>>;
    const [, body] = await Promise.all([identityPromise, bodyPromise]);

    const boardScope = body.board === undefined ? "default" : typeof body.board === "string" ? body.board : "";
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(boardScope)) return NextResponse.json({ error: "Invalid board." }, { status: 400 });
    const runtimeId = typeof body.runtimeId === "string" ? body.runtimeId.trim() : "";
    const title = typeof body.title === "string" ? body.title.trim() : "";
    const detail = typeof body.body === "string" ? body.body.trim() : "";
    const assignee = typeof body.assignee === "string" ? body.assignee.trim() : "";
    const parentTaskId = typeof body.parentTaskId === "string" ? body.parentTaskId.trim() : "";
    const workspace = typeof body.workspace === "string" ? body.workspace.trim() : "";
    const skills = typeof body.skills === "string" ? body.skills.trim() : "";
    const status = typeof body.status === "string" ? body.status.trim() : "";
    const priorityRaw = typeof body.priority === "number" ? body.priority : 0;
    const priority = Number.isFinite(priorityRaw) ? Math.max(0, Math.min(9, Math.trunc(priorityRaw))) : 0;

    if (!runtimeId) {
      return NextResponse.json({ error: "Pick which Saad should run this." }, { status: 400 });
    }
    if (title.length < 1 || title.length > 500) {
      return NextResponse.json({ error: "A task needs a title (under 500 characters)." }, { status: 400 });
    }
    if (detail.length > 20000) {
      return NextResponse.json({ error: "The task description is too long." }, { status: 400 });
    }
    if (workspace.length > 512 || (
      workspace && !/^(scratch|worktree|worktree:.+|dir:.+)$/.test(workspace)
    )) {
      return NextResponse.json({ error: "Pick scratch, worktree, or dir:<path>." }, { status: 400 });
    }
    if (skills.length > 2000) {
      return NextResponse.json({ error: "The skill list is too long." }, { status: 400 });
    }
    // A new card is either parked in triage for the runtime's specifier to
    // flesh out, or dispatched straight to the board as todo. The worker only
    // special-cases "triage" (adds --triage); any other value creates a normal
    // dispatchable card. Reject anything outside that pair so a typo can't ride
    // through to the CLI.
    if (status && status !== "triage" && status !== "todo") {
      return NextResponse.json({ error: "A new task can start as triage or todo." }, { status: 400 });
    }

    const supabase = await createClient();
    const { data, error } = await supabase.rpc(boardScope === "default" ? "enqueue_agent_task_op" : "enqueue_scoped_agent_task_op", {
        ...(boardScope === "default" ? {} : { target_board: boardScope }),
      target_runtime_id: runtimeId,
      target_op: "create",
      target_title: title,
      target_body: detail || undefined,
      target_assignee: assignee || undefined,
      target_priority: priority,
      target_parent_task_id: parentTaskId || undefined,
      target_workspace: workspace || undefined,
      target_skills: skills || undefined,
      target_status: status || undefined,
    });
    if (error || !data) {
      const status = error?.message?.includes("access") ? 403
        : error?.message?.includes("Too many") ? 429 : 502;
      return NextResponse.json({ error: error?.message || "The task could not be queued." }, { status });
    }
    return NextResponse.json({ opId: data, status: "queued" }, { status: 202 });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }
    return NextResponse.json({ error: "The task could not be queued." }, { status: 502 });
  }
}
