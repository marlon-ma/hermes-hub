import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

/**
 * One action across many cards: block, unblock, promote, complete, archive, or
 * reassign. Each card becomes its own queued op (the worker runs one
 * `hermes kanban` call per op), so a partial failure fails only that card.
 */
const ACTIONS = new Set([
  "unblock", "archive", "complete", "block", "promote", "reassign", "schedule",
]);

export async function POST(request: Request) {
  try {
    const identityPromise = requireDashboardIdentity();
    const bodyPromise = request.json() as Promise<Record<string, unknown>>;
    const [, body] = await Promise.all([identityPromise, bodyPromise]);

    const boardScope = body.board === undefined ? "default" : typeof body.board === "string" ? body.board : "";
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(boardScope)) return NextResponse.json({ error: "Invalid board." }, { status: 400 });
    const runtimeId = typeof body.runtimeId === "string" ? body.runtimeId.trim() : "";
    const action = typeof body.action === "string" ? body.action : "";
    const text = typeof body.text === "string" ? body.text.trim() : "";
    const assignee = typeof body.assignee === "string" ? body.assignee.trim() : "";
    const kind = typeof body.kind === "string" ? body.kind.trim() : "";
    const taskIds = Array.isArray(body.taskIds)
      ? body.taskIds.filter((id): id is string => typeof id === "string" && id.length > 0).slice(0, 50)
      : [];

    if (!ACTIONS.has(action)) {
      return NextResponse.json({ error: "Unknown batch action." }, { status: 400 });
    }
    if (!runtimeId || taskIds.length === 0) {
      return NextResponse.json({ error: "Batch actions need a runtime and at least one task." }, { status: 400 });
    }
    if (taskIds.some((id) => id.length > 128)) {
      return NextResponse.json({ error: "A task id is too long." }, { status: 400 });
    }
    if (action === "reassign" && (!assignee || assignee.length > 128)) {
      return NextResponse.json({ error: "Pick a profile to reassign to." }, { status: 400 });
    }
    if (text.length > 8000) {
      return NextResponse.json({ error: "That note is too long." }, { status: 400 });
    }

    const supabase = await createClient();
    // Each card is its own op, so the enqueues are independent: fire them all
    // at once and partition the results in the caller's order.
    const results = await Promise.all(taskIds.map((taskId) =>
      supabase.rpc(boardScope === "default" ? "enqueue_agent_task_op" : "enqueue_scoped_agent_task_op", {
        ...(boardScope === "default" ? {} : { target_board: boardScope }),
        target_runtime_id: runtimeId,
        target_op: action,
        target_task_id: taskId,
        target_note: text || undefined,
        target_assignee: action === "reassign" ? assignee : undefined,
        target_status: action === "block" ? (kind || "needs_input") : undefined,
      }),
    ));
    const queued: string[] = [];
    const failed: Array<{ taskId: string; error: string }> = [];
    results.forEach(({ data, error }, index) => {
      const taskId = taskIds[index];
      if (error || !data) {
        failed.push({ taskId, error: error?.message ?? "could not be queued" });
      } else {
        queued.push(taskId);
      }
    });
    return NextResponse.json({ queued, failed }, { status: failed.length ? 207 : 202 });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }
    return NextResponse.json({ error: "The batch action could not be queued." }, { status: 502 });
  }
}
