import { NextResponse } from "next/server";
import { getAssigneePresence } from "@/lib/hermes/agent-hub";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { previewMode } from "@/lib/hermes/preview";
import { canReadTaskForRuntime } from "@/lib/hermes/shared-task-access";
import { getWorkerTaskDetail } from "@/lib/hermes/worker-bridge";
import { createClient } from "@/lib/supabase/server";

/**
 * Act on an existing Kanban task: comment, unblock (return it to the queue),
 * archive, specify (the runtime's auxiliary LLM rewrites a triage card into a
 * full spec and promotes it), reassign, complete, block, promote, or schedule.
 * Each becomes a queued op the worker turns into `hermes kanban …`. `taskId`
 * is the Kanban task id (from the board); `runtimeId` names the runtime it
 * lives on so `enqueue_agent_task_op` can authorize against the right one.
 */
const ACTIONS = new Set([
  "comment", "unblock", "archive", "specify",
  "reassign", "complete", "block", "promote", "schedule", "reclaim", "delete", "request-review", "request-changes", "reopen-review",
]);

/** The drawer's full detail: runs, comments, events, log tail. */
export async function GET(
  request: Request,
  context: { params: Promise<{ taskId: string }> },
) {
  try {
    const identityPromise = requireDashboardIdentity();
    const [{ taskId }, identity] = await Promise.all([context.params, identityPromise]);
    const params = new URL(request.url).searchParams;
    const boardScope = params.get("board") ?? "default";
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(boardScope)) return NextResponse.json({ error: "Invalid board." }, { status: 400 });
    const runtimeId = params.get("runtimeId")?.trim() ?? "";
    // The card's assignee, when the drawer wants the agent's presence strip.
    // Joined here rather than on the board route: the board polls every 5s for
    // every open tab, while this read rides the drawer's slower per-card poll.
    const assignee = params.get("assignee")?.trim() ?? "";
    if (!runtimeId || !taskId) {
      return NextResponse.json({ error: "A task and a runtime are required." }, { status: 400 });
    }
    // Local UI preview: a canned detail so the drawer can be looked at.
    if (previewMode) {
      return NextResponse.json({
        detail: {
          board: boardScope,
          body: "## Spec\n\nReview every corridor's send fee against the partner's new cost sheet and flag anything priced below cost.\n\n## Decided by the agent\n\n- Scope: the four live corridors only.\n\n## Open questions\n\n- none",
          runs: [{ runRef: 1, profile: "saad", status: "completed", outcome: "completed", error: null, summary: "Three corridors below cost; memo attached.", metadata: { changed_files: [] }, startedAt: new Date(Date.now() - 3 * 3600_000).toISOString(), finishedAt: new Date(Date.now() - 2 * 3600_000).toISOString() }],
          comments: [{ author: "saad", body: "Pulled the **cost sheet** from Fern; margins in `corridor-fees.csv`.", createdAt: new Date(Date.now() - 2.5 * 3600_000).toISOString() }],
          events: [
            { kind: "created", payload: {}, runId: null, createdAt: new Date(Date.now() - 5 * 3600_000).toISOString() },
            { kind: "claimed", payload: { profile: "saad" }, runId: 1, createdAt: new Date(Date.now() - 3 * 3600_000).toISOString() },
            { kind: "completed", payload: { summary: "Three corridors below cost" }, runId: 1, createdAt: new Date(Date.now() - 2 * 3600_000).toISOString() },
          ],
          logTail: null, blockKind: null, blockReason: null, parents: [], children: [],
        },
        presence: null,
      });
    }
    // Runtime owners and tasks-scoped grantees both pass; everyone else gets
    // the same 404 as an unknown task so existence is not leaked.
    const supabase = await createClient();
    if (!(await canReadTaskForRuntime(supabase, identity, runtimeId, taskId, boardScope))) {
      return NextResponse.json({ error: "Task detail is not available." }, { status: 404 });
    }
    const [detail, presence] = await Promise.all([
      getWorkerTaskDetail(identity, runtimeId, taskId, boardScope),
      assignee ? getAssigneePresence(identity, runtimeId, assignee) : Promise.resolve(null),
    ]);
    if (!detail) {
      return NextResponse.json({ error: "Task detail is not available yet." }, { status: 404 });
    }
    return NextResponse.json({ detail, presence });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Task detail is not available." }, { status: 502 });
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ taskId: string }> },
) {
  try {
    const identityPromise = requireDashboardIdentity();
    const bodyPromise = request.json() as Promise<Record<string, unknown>>;
    const [{ taskId }, , body] = await Promise.all([context.params, identityPromise, bodyPromise]);

    const boardScope = body.board === undefined ? "default" : typeof body.board === "string" ? body.board : "";
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(boardScope)) return NextResponse.json({ error: "Invalid board." }, { status: 400 });
    const action = typeof body.action === "string" ? body.action : "";
    const runtimeId = typeof body.runtimeId === "string" ? body.runtimeId.trim() : "";
    const text = typeof body.text === "string" ? body.text.trim() : "";
    const assignee = typeof body.assignee === "string" ? body.assignee.trim() : "";
    const kind = typeof body.kind === "string" ? body.kind.trim() : "";

    if (!ACTIONS.has(action)) {
      return NextResponse.json({ error: "Unknown task action." }, { status: 400 });
    }
    if (!runtimeId || !taskId) {
      return NextResponse.json({ error: "This action needs a task and a runtime." }, { status: 400 });
    }
    if (action === "comment" && (text.length < 1 || text.length > 8000)) {
      return NextResponse.json({ error: "A comment needs text (under 8000 characters)." }, { status: 400 });
    }
    if (text.length > 8000) {
      return NextResponse.json({ error: "That note is too long." }, { status: 400 });
    }
    if (action === "reassign" || action === "request-review") {
      if (!assignee || (action === "request-review" && assignee === "none") || (assignee !== "none" && assignee.length > 128)) {
        return NextResponse.json({ error: "Pick a profile to reassign to." }, { status: 400 });
      }
    }
    if (action === "request-changes" && !text) return NextResponse.json({ error: "Explain the requested changes." }, { status: 400 });
    if (action === "block" && kind && !["capability", "dependency", "needs_input", "transient"].includes(kind)) {
      return NextResponse.json({ error: "That block kind is not valid." }, { status: 400 });
    }

    const supabase = await createClient();
    const { data, error } = await supabase.rpc(boardScope === "default" ? "enqueue_agent_task_op" : "enqueue_scoped_agent_task_op", {
      ...(boardScope === "default" ? {} : { target_board: boardScope }),
      target_runtime_id: runtimeId,
      target_op: action,
      target_task_id: taskId,
      // Comment body, unblock reason, complete result, block reason, or the
      // promote/schedule note. Ignored for archive/specify.
      target_note: text || undefined,
      target_assignee: ["reassign", "request-review"].includes(action) ? assignee : undefined,
      // Block kind (needs_input by default), or undefined for other actions.
      target_status: action === "block" ? (kind || "needs_input") : undefined,
    });
    if (error || !data) {
      const status = error?.message?.includes("access") ? 403
        : error?.message?.includes("Too many") ? 429 : 502;
      return NextResponse.json({ error: error?.message || "That action could not be queued." }, { status });
    }
    return NextResponse.json({ opId: data, status: "queued" }, { status: 202 });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }
    return NextResponse.json({ error: "That action could not be queued." }, { status: 502 });
  }
}
