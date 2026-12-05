import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { buildRuntimeChatMessage } from "@/lib/hermes/chat-multimodal";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import { previewMode } from "@/lib/hermes/preview";
import { crossOriginBlocked, rateLimit } from "@/lib/hermes/rate-limit";
import {
  HermesRuntimeError,
  runtimeSessionId,
  streamRuntimeChat,
} from "@/lib/hermes/runtime-client";
import {
  resolveAuthorizedRuntimeTarget,
  RuntimeRoutingError,
} from "@/lib/hermes/runtime-target";
import { getSharedProject } from "@/lib/hermes/shared-projects";

export const runtime = "nodejs";
export const maxDuration = 300;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SEED_BUDGET = 16_000; // chars of transcript in the seed turn; runtime job cap is 20k

// "Continue in your Saad" (phase 2 reply). The shared copy in Postgres stays
// immutable; this forks the transcript into the RECIPIENT'S OWN runtime as a
// new conversation seeded with the shared messages. Their runtime, their
// container, their data from here on — which is also why revoke-after-fork
// keeps the fork (stated in the revoke UI).
export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
) {
  try {
    const identity = await requireDashboardIdentity();
    if (crossOriginBlocked(request)) {
      return NextResponse.json({ error: "Cross-origin request rejected." }, { status: 403 });
    }
    if (previewMode) {
      return NextResponse.json({ error: "Forking is not available in UI preview." }, { status: 503 });
    }
    if (!rateLimit(`project-fork:${identity.userId}`, { limit: 10, windowSeconds: 3600 })) {
      return NextResponse.json({ error: "Too many forks — try again in a while." }, { status: 429 });
    }
    const { projectId } = await context.params;
    if (!UUID.test(projectId)) {
      return NextResponse.json({ error: "Invalid project." }, { status: 400 });
    }

    // RLS decides visibility, same as the read path: no live grant, no fork.
    const project = await getSharedProject(projectId);
    if (!project) {
      return NextResponse.json({ error: "This project is not available." }, { status: 404 });
    }

    let target;
    try {
      target = await resolveAuthorizedRuntimeTarget(identity, "personal");
    } catch {
      return NextResponse.json(
        { error: "Set up your My Saad first — the fork runs in your own runtime." },
        { status: 409 },
      );
    }

    // Newest turns win the budget: a fork continues the end of a discussion,
    // not its preamble.
    const rendered: string[] = [];
    let used = 0;
    let truncated = false;
    for (const message of [...project.messages].reverse()) {
      const label = message.role === "assistant" ? "Saad" : project.ownerLabel;
      const block = `**${label}:**\n${message.content}`;
      if (used + block.length > SEED_BUDGET) {
        truncated = true;
        break;
      }
      rendered.unshift(block);
      used += block.length + 2;
    }
    const seed = [
      `I'm continuing a project ${project.ownerLabel} shared with me: "${project.title}".`,
      "Here is the shared transcript for context. Read it, keep it in mind for this conversation, and reply with a one-line summary of where things stand so I can pick it up.",
      truncated ? "(Earlier messages were omitted to fit — the latest turns are below.)" : "",
      "---",
      rendered.join("\n\n"),
    ].filter(Boolean).join("\n\n");

    const conversationId = randomUUID();
    const sessionId = runtimeSessionId(identity, "personal", conversationId);
    const response = await streamRuntimeChat({
      message: buildRuntimeChatMessage(seed, []),
      sessionId,
      sessionKey: `${identity.userId}:personal`,
      signal: request.signal,
      target,
      // The origin badge, carried where every surface already shows it.
      title: `Forked from ${project.ownerLabel} · ${project.title}`.slice(0, 72),
    });

    // Drain the seeding turn server-side; the caller lands in the finished
    // conversation via the ?conversation= deep link rather than mid-stream.
    const reader = response.body?.getReader();
    if (reader) {
      for (;;) {
        const { done } = await reader.read();
        if (done) break;
      }
    }

    return NextResponse.json({ conversationId });
  } catch (error) {
    if (
      error instanceof DashboardAuthError ||
      error instanceof RuntimeRoutingError ||
      error instanceof HermesRuntimeError
    ) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "This project could not be forked." }, { status: 502 });
  }
}
