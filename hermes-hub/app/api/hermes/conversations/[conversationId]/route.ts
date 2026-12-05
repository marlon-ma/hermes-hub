import { NextResponse } from "next/server";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import {
  deleteRuntimeConversation,
  getRuntimeConversationMessages,
  HermesRuntimeError,
} from "@/lib/hermes/runtime-client";
import {
  resolveAuthorizedAgentTarget,
  resolveAuthorizedRuntimeTarget,
  RuntimeRoutingError,
} from "@/lib/hermes/runtime-target";
import { createClient } from "@/lib/supabase/server";

const CONVERSATION_ID = /^[a-zA-Z0-9_-]{1,80}$/;
const AGENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The target a request addresses: an agent's own profile when `agent` names
 *  one, otherwise the workspace default runtime. */
async function resolveRequestTarget(
  identity: Awaited<ReturnType<typeof requireDashboardIdentity>>,
  url: URL,
  workspace: "company" | "personal",
) {
  const requestedAgent = url.searchParams.get("agent");
  if (requestedAgent && AGENT_ID.test(requestedAgent)) {
    return (await resolveAuthorizedAgentTarget(identity, requestedAgent)).target;
  }
  return resolveAuthorizedRuntimeTarget(identity, workspace);
}

export async function GET(
  request: Request,
  context: { params: Promise<{ conversationId: string }> },
) {
  try {
    const identity = await requireDashboardIdentity();
    const { conversationId } = await context.params;
    if (!CONVERSATION_ID.test(conversationId)) {
      return NextResponse.json({ error: "Invalid conversation ID." }, { status: 400 });
    }
    const url = new URL(request.url);
    const requestedWorkspace = url.searchParams.get("workspace");
    if (requestedWorkspace !== "company" && requestedWorkspace !== "personal") {
      return NextResponse.json({ error: "A valid workspace is required." }, { status: 400 });
    }
    const target = await resolveRequestTarget(identity, url, requestedWorkspace);
    const messages = await getRuntimeConversationMessages({
      conversationId,
      identity,
      target,
      workspaceMode: requestedWorkspace,
    });
    return NextResponse.json({
      conversationId,
      messages,
      workspaceMode: requestedWorkspace,
    }, {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    if (
      error instanceof DashboardAuthError ||
      error instanceof RuntimeRoutingError ||
      error instanceof HermesRuntimeError
    ) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Saad could not load this conversation." }, { status: 502 });
  }
}

/** Removes the conversation from the runtime. Any snapshot the owner already
 *  shared is deliberately left alone — recipients hold that copy, and revoking
 *  their access has to be an explicit act, not a side effect of tidying a
 *  sidebar. The response reports whether such a snapshot still exists so the
 *  UI can say so. */
export async function DELETE(
  request: Request,
  context: { params: Promise<{ conversationId: string }> },
) {
  try {
    const identity = await requireDashboardIdentity();
    const { conversationId } = await context.params;
    if (!CONVERSATION_ID.test(conversationId)) {
      return NextResponse.json({ error: "Invalid conversation ID." }, { status: 400 });
    }
    const url = new URL(request.url);
    const requestedWorkspace = url.searchParams.get("workspace");
    if (requestedWorkspace !== "company" && requestedWorkspace !== "personal") {
      return NextResponse.json({ error: "A valid workspace is required." }, { status: 400 });
    }

    const target = await resolveRequestTarget(identity, url, requestedWorkspace);
    await deleteRuntimeConversation({
      conversationId,
      identity,
      target,
      workspaceMode: requestedWorkspace,
    });

    const supabase = await createClient();
    const { data } = await supabase
      .from("shared_projects")
      .select("id")
      .eq("source_conversation_id", conversationId)
      .maybeSingle();

    return NextResponse.json({ deleted: true, sharedCopyRemains: Boolean(data) });
  } catch (error) {
    if (
      error instanceof DashboardAuthError ||
      error instanceof RuntimeRoutingError ||
      error instanceof HermesRuntimeError
    ) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Saad could not delete this conversation." }, { status: 502 });
  }
}
