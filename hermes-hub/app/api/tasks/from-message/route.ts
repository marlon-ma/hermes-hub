import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { getTaskRuntimes } from "@/lib/hermes/kanban";
import { crossOriginBlocked } from "@/lib/hermes/rate-limit";
import { createClient } from "@/lib/supabase/server";

const MAX_TITLE = 500;
const MAX_BODY = 20000;

/** First non-empty line, trimmed to a card title. */
function titleFrom(text: string): string {
  const line = text.split("\n").map((part) => part.trim()).find(Boolean) ?? text.trim();
  // Strip common markdown heading/bullet marks so the card reads as a task.
  return line.replace(/^[#>\-*\d.\s]+/, "").slice(0, MAX_TITLE) || "Follow up";
}

/**
 * Turn something said in chat into a card on the board.
 *
 * The explicit half of dispatch: rather than guessing which turns are work,
 * the Hub lets the person promote one. The runtime is resolved server-side
 * (their personal board by default), and the enqueue is an ordinary
 * user-authored create — the same path as the New task dialog.
 */
export async function POST(request: Request) {
  try {
    if (crossOriginBlocked(request)) {
      return NextResponse.json({ error: "Cross-origin request rejected." }, { status: 403 });
    }
    const identity = await requireDashboardIdentity();
    const body = (await request.json()) as {
      content?: unknown;
      title?: unknown;
      conversationId?: unknown;
      runtimeId?: unknown;
      board?: unknown;
    };
    const boardScope = body.board === undefined ? "default" : typeof body.board === "string" ? body.board : "";
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(boardScope)) return NextResponse.json({ error: "Invalid board." }, { status: 400 });
    const content = typeof body.content === "string" ? body.content.trim() : "";
    if (!content) {
      return NextResponse.json({ error: "There's nothing to turn into a task." }, { status: 400 });
    }
    const title = typeof body.title === "string" && body.title.trim()
      ? body.title.trim().slice(0, MAX_TITLE)
      : titleFrom(content);

    const runtimes = await getTaskRuntimes(identity);
    const requested = typeof body.runtimeId === "string" ? body.runtimeId : null;
    if (requested && !runtimes.some((entry) => entry.runtimeId === requested)) return NextResponse.json({ error: "Runtime access denied." }, { status: 403 });
    // Honor an explicit runtime only when the caller actually has access to it;
    // otherwise fall back to their default board (personal first).
    const runtime = (requested && runtimes.find((entry) => entry.runtimeId === requested))
      ?? runtimes.find((entry) => entry.workspaceMode === "personal")
      ?? runtimes[0];
    if (!runtime) {
      return NextResponse.json({ error: "Set up My Saad first — there's no board yet." }, { status: 409 });
    }

    const conversationId = typeof body.conversationId === "string" ? body.conversationId.trim() : "";
    // Keep the trail back to where this came from, inside the card body: task
    // content lives in the container, so this is the only durable link.
    const detail = [
      content.slice(0, MAX_BODY),
      conversationId ? `\n\n— From a Hub conversation (${conversationId.slice(0, 200)})` : "",
    ].join("").slice(0, MAX_BODY);

    const supabase = await createClient();
    const { data, error } = await supabase.rpc(boardScope === "default" ? "enqueue_agent_task_op" : "enqueue_scoped_agent_task_op", {
        ...(boardScope === "default" ? {} : { target_board: boardScope }),
      target_runtime_id: runtime.runtimeId,
      target_op: "create",
      target_title: title,
      target_body: detail || undefined,
      target_priority: 0,
    });
    if (error || !data) {
      const status = error?.message?.includes("access") ? 403
        : error?.message?.includes("Too many") ? 429 : 502;
      return NextResponse.json({ error: error?.message || "The task could not be queued." }, { status });
    }
    return NextResponse.json({ opId: data, runtimeId: runtime.runtimeId, board: boardScope, title }, { status: 202 });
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
