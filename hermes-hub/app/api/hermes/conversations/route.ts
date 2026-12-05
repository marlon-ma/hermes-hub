import { NextResponse } from "next/server";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import {
  HermesRuntimeError,
  listRuntimeConversations,
} from "@/lib/hermes/runtime-client";
import {
  resolveAuthorizedAgentTarget,
  resolveAuthorizedRuntimeTarget,
  RuntimeRoutingError,
} from "@/lib/hermes/runtime-target";

const AGENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function GET(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    const url = new URL(request.url);
    const requestedWorkspace = url.searchParams.get("workspace");
    if (requestedWorkspace !== "company" && requestedWorkspace !== "personal") {
      return NextResponse.json({ error: "A valid workspace is required." }, { status: 400 });
    }
    const requestedAgent = url.searchParams.get("agent");
    const target = requestedAgent && AGENT_ID.test(requestedAgent)
      ? (await resolveAuthorizedAgentTarget(identity, requestedAgent)).target
      : await resolveAuthorizedRuntimeTarget(identity, requestedWorkspace);
    const conversations = await listRuntimeConversations({
      identity,
      target,
      workspaceMode: requestedWorkspace,
    });
    return NextResponse.json(
      { conversations },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    if (
      error instanceof DashboardAuthError ||
      error instanceof RuntimeRoutingError ||
      error instanceof HermesRuntimeError
    ) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Saad could not load conversations." }, { status: 502 });
  }
}
