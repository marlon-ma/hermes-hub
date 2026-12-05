import { NextResponse } from "next/server";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import { resolveOfficeChatTarget } from "@/lib/hermes/office-chat";
import { HermesRuntimeError } from "@/lib/hermes/runtime-client";
import { RuntimeRoutingError } from "@/lib/hermes/runtime-target";
import { isOfficeAgentId, OFFICE_MAIN_AGENT_ID } from "@/lib/office-chat-target";

export const runtime = "nodejs";

/**
 * GET /api/office/chat?workspace=<company|personal>&agent=<officeAgentId>
 *
 * The conversation the chat pane beside the 3D office opens for a desk. The
 * office iframe only ever hands the hub an agent id; this is where that id
 * becomes a routed conversation (the agent's own profile when it has one,
 * the office's workspace session otherwise) using the caller's own access.
 */
export async function GET(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    const url = new URL(request.url);
    const workspace = url.searchParams.get("workspace");
    if (workspace !== "company" && workspace !== "personal") {
      return NextResponse.json({ error: "A valid workspace is required." }, { status: 400 });
    }
    const agent = url.searchParams.get("agent") ?? OFFICE_MAIN_AGENT_ID;
    if (!isOfficeAgentId(agent)) {
      return NextResponse.json({ error: "A valid office agent is required." }, { status: 400 });
    }
    const target = await resolveOfficeChatTarget(identity, workspace, agent);
    return NextResponse.json(target, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    if (
      error instanceof DashboardAuthError ||
      error instanceof RuntimeRoutingError ||
      error instanceof HermesRuntimeError
    ) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "This desk's conversation could not be opened." }, { status: 502 });
  }
}
