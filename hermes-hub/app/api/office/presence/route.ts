import { NextResponse } from "next/server";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import { crossOriginBlocked, rateLimit } from "@/lib/hermes/rate-limit";
import { resolveAuthorizedRuntime, RuntimeRoutingError } from "@/lib/hermes/runtime-target";
import { postWorkerPresence } from "@/lib/hermes/worker-bridge";
import { isOfficeAgentId } from "@/lib/office-chat-target";

export const runtime = "nodejs";

/**
 * POST /api/office/presence  { workspace, agentId, status: "working" | "idle" }
 *
 * The chat pane beside the office reports its turn lifecycle for a desk, so
 * the Agents tab lights the agent up ("working — In a chat from the Office")
 * the way the office's own dock used to. The caller may only mark desks on a
 * runtime it is authorized for; the worker maps the id onto a hub definition
 * and ignores desks it cannot match. Best-effort by design: the response
 * reports whether the worker took it, never an error the chat should show.
 */
export async function POST(request: Request) {
  try {
    if (crossOriginBlocked(request)) {
      return NextResponse.json({ error: "Cross-origin request blocked." }, { status: 403 });
    }
    const identity = await requireDashboardIdentity();
    if (!rateLimit(`office-presence:${identity.userId}`, { limit: 120, windowSeconds: 60 })) {
      return NextResponse.json({ error: "Too many presence updates." }, { status: 429 });
    }
    const body = (await request.json().catch(() => null)) as
      | { workspace?: unknown; agentId?: unknown; status?: unknown }
      | null;
    const workspace = body?.workspace;
    if (workspace !== "company" && workspace !== "personal") {
      return NextResponse.json({ error: "A valid workspace is required." }, { status: 400 });
    }
    if (!isOfficeAgentId(body?.agentId)) {
      return NextResponse.json({ error: "A valid office agent is required." }, { status: 400 });
    }
    const status = body?.status;
    if (status !== "working" && status !== "idle") {
      return NextResponse.json({ error: "A valid status is required." }, { status: 400 });
    }
    const { runtimeId } = await resolveAuthorizedRuntime(identity, workspace);
    const accepted = await postWorkerPresence({
      runtimeId,
      agentId: body.agentId,
      status,
      summary: status === "working" ? "In a chat from the Office" : undefined,
    });
    return NextResponse.json({ ok: true, accepted });
  } catch (error) {
    if (error instanceof DashboardAuthError || error instanceof RuntimeRoutingError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ ok: false, accepted: false });
  }
}
