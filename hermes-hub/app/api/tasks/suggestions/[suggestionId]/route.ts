import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { crossOriginBlocked } from "@/lib/hermes/rate-limit";
import { createClient } from "@/lib/supabase/server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Accept or dismiss one suggestion.
 *
 * Accepting enqueues an ordinary create op **as the signed-in employee** — the
 * same path the New task dialog uses — so the board never receives a card the
 * person did not ask for, and the agent is recorded as the suggester rather
 * than the requester. Dismissing just closes it; nothing reaches the runtime.
 */
export async function POST(request: Request, { params }: { params: Promise<{ suggestionId: string }> }) {
  try {
    if (crossOriginBlocked(request)) {
      return NextResponse.json({ error: "Cross-origin request rejected." }, { status: 403 });
    }
    const identity = await requireDashboardIdentity();
    const { suggestionId } = await params;
    if (!UUID.test(suggestionId)) {
      return NextResponse.json({ error: "Unknown suggestion." }, { status: 400 });
    }
    const body = (await request.json()) as { action?: unknown; board?: unknown };
    const boardScope = body.board === undefined ? "default" : typeof body.board === "string" ? body.board : "";
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(boardScope)) return NextResponse.json({ error: "Invalid board." }, { status: 400 });
    const action = body.action === "accept" ? "accept" : body.action === "dismiss" ? "dismiss" : null;
    if (!action) {
      return NextResponse.json({ error: "Choose accept or dismiss." }, { status: 400 });
    }

    const supabase = await createClient();
    const { data: suggestion, error: readError } = await supabase
      .from("personal_task_suggestions")
      .select("id,runtime_id,title,body,assignee,status")
      .eq("id", suggestionId)
      .eq("user_id", identity.userId)
      .maybeSingle();
    if (readError || !suggestion) {
      return NextResponse.json({ error: "Unknown suggestion." }, { status: 404 });
    }
    if (suggestion.status !== "suggested") {
      return NextResponse.json({ error: "This suggestion was already decided." }, { status: 409 });
    }

    if (action === "dismiss") {
      const { error } = await supabase
        .from("personal_task_suggestions")
        .update({ status: "dismissed", decided_at: new Date().toISOString() })
        .eq("id", suggestionId);
      if (error) {
        return NextResponse.json({ error: "That could not be dismissed." }, { status: 502 });
      }
      return NextResponse.json({ status: "dismissed" });
    }

    // Accept: enqueue exactly like a hand-written task, then record the link.
    const { data: opId, error: enqueueError } = await supabase.rpc(boardScope === "default" ? "enqueue_agent_task_op" : "enqueue_scoped_agent_task_op", {
      ...(boardScope === "default" ? {} : { target_board: boardScope }),
      target_runtime_id: suggestion.runtime_id,
      target_op: "create",
      target_title: suggestion.title,
      target_body: suggestion.body || undefined,
      target_assignee: suggestion.assignee || undefined,
      target_priority: 0,
    });
    if (enqueueError || !opId) {
      const status = enqueueError?.message?.includes("access") ? 403
        : enqueueError?.message?.includes("Too many") ? 429 : 502;
      return NextResponse.json(
        { error: enqueueError?.message || "The task could not be queued." },
        { status },
      );
    }

    // The card id only exists once the worker runs the op, so record the
    // decision now and let the board be the source of truth for the card.
    await supabase
      .from("personal_task_suggestions")
      .update({ status: "accepted", decided_at: new Date().toISOString() })
      .eq("id", suggestionId);

    return NextResponse.json({ status: "accepted", opId }, { status: 202 });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }
    return NextResponse.json({ error: "That could not be saved." }, { status: 502 });
  }
}
