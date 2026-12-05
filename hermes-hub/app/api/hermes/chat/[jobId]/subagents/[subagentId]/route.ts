import { NextResponse } from "next/server";
import { isChatCommandId } from "@/lib/hermes/chat-command";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { crossOriginBlocked } from "@/lib/hermes/rate-limit";
import { HermesRuntimeError, steerRuntimeSubagent } from "@/lib/hermes/runtime-client";
import {
  resolveAuthorizedAgentTarget,
  resolveAuthorizedRuntime,
  RuntimeRoutingError,
} from "@/lib/hermes/runtime-target";
import { createClient } from "@/lib/supabase/server";

const AGENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SUBAGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const WORKSPACE = new Set(["personal", "company"]);

/**
 * Steer one delegated child of a running chat turn. The parent run's steer
 * (POST on the command) nudges the agent itself; this reaches the specific
 * child it spawned with delegate_task — "narrow the search to Q2", "stop
 * reading that repo" — without stopping anything. Authority is the command's
 * durable run id: the runtime checks that the child was commissioned by that
 * run's conversation before it queues the note.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ jobId: string; subagentId: string }> },
) {
  try {
    const { jobId, subagentId } = await context.params;
    if (!isChatCommandId(jobId)) {
      return NextResponse.json({ error: "Invalid chat command id." }, { status: 400 });
    }
    if (!SUBAGENT_ID.test(subagentId)) {
      return NextResponse.json({ error: "Invalid subagent id." }, { status: 400 });
    }
    if (crossOriginBlocked(request)) {
      return NextResponse.json({ error: "Cross-origin request rejected." }, { status: 403 });
    }
    const body = await request.json().catch(() => null) as { text?: unknown } | null;
    const text = typeof body?.text === "string" ? body.text.trim() : "";
    if (!text) return NextResponse.json({ error: "Steer text is required." }, { status: 400 });
    if (text.length > 4_000) {
      return NextResponse.json({ error: "Steer notes can be at most 4,000 characters." }, { status: 400 });
    }

    const identity = await requireDashboardIdentity();
    const url = new URL(request.url);
    const workspaceMode = url.searchParams.get("workspace") ?? "";
    const agentId = url.searchParams.get("agent") ?? "";
    if (!WORKSPACE.has(workspaceMode)) {
      return NextResponse.json({ error: "A valid workspace is required." }, { status: 400 });
    }
    if (agentId && !AGENT_ID.test(agentId)) {
      return NextResponse.json({ error: "A valid Agent is required." }, { status: 400 });
    }

    const supabase = await createClient();
    const { data: command } = await supabase
      .from("runtime_chat_commands")
      .select("state,runtime_id,runtime_profile,runtime_run_id")
      .eq("id", jobId)
      .eq("user_id", identity.userId)
      .maybeSingle();
    if (!command) return NextResponse.json({ error: "Chat command was not found." }, { status: 404 });
    if (command.state !== "running" || typeof command.runtime_run_id !== "string") {
      return NextResponse.json(
        { error: "This turn is not running, so there is nothing to steer.", state: command.state },
        { status: 409 },
      );
    }
    const resolved = agentId
      ? await resolveAuthorizedAgentTarget(identity, agentId)
      : await resolveAuthorizedRuntime(identity, workspaceMode as "personal" | "company");
    if (resolved.runtimeId !== command.runtime_id || (resolved.target.profile ?? null) !== command.runtime_profile) {
      return NextResponse.json({ error: "The command's execution runtime has been replaced." }, { status: 409 });
    }
    const steered = await steerRuntimeSubagent({
      runId: command.runtime_run_id,
      subagentId,
      target: resolved.target,
      text,
    });
    if (!steered.accepted) {
      const reason = steered.reason ?? "";
      const message = reason === "subagent_not_found"
        ? "That helper has already finished."
        : reason === "subagent_not_owned"
          ? "That helper does not belong to this turn."
          : "The helper is between steps and did not take the note.";
      return NextResponse.json({ error: message, reason }, { status: 409 });
    }
    return NextResponse.json({ commandId: jobId, subagentId, steered: true });
  } catch (error) {
    if (
      error instanceof DashboardAuthError ||
      error instanceof RuntimeRoutingError ||
      error instanceof HermesRuntimeError
    ) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "The steer could not be delivered." }, { status: 502 });
  }
}
