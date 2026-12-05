import { NextResponse } from "next/server";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import {
  getRuntimeWorkspaces,
  RuntimeQueueError,
} from "@/lib/hermes/runtime-queue";
import { getRuntimeHealth, HermesRuntimeError } from "@/lib/hermes/runtime-client";
import {
  resolveAuthorizedRuntimeTarget,
  RuntimeRoutingError,
} from "@/lib/hermes/runtime-target";
import { chatRecoveryPrincipal } from "@/lib/hermes/chat-recovery-principal";

export const runtime = "nodejs";

export async function GET(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    const searchParams = new URL(request.url).searchParams;
    const requestedWorkspace = searchParams.get("workspace");
    const requestedPrincipal = searchParams.get("principal");
    if (requestedPrincipal && requestedPrincipal !== chatRecoveryPrincipal(identity)) {
      return NextResponse.json(
        { connected: false, error: "Your signed-in account or organization changed.", state: "identity_changed" },
        { status: 409 },
      );
    }
    if (requestedWorkspace !== "company" && requestedWorkspace !== "personal") {
      return NextResponse.json(
        { connected: false, error: "A valid workspace is required." },
        { status: 400 },
      );
    }
    const [workspaces, target] = await Promise.all([
      getRuntimeWorkspaces(identity),
      resolveAuthorizedRuntimeTarget(identity, requestedWorkspace),
    ]);
    const health = await getRuntimeHealth(target, request.signal);
    return NextResponse.json({
      connected: true,
      health: { transport: "direct", runtime: health },
      workspaces,
    });
  } catch (error) {
    if (
      error instanceof DashboardAuthError ||
      error instanceof RuntimeQueueError ||
      error instanceof RuntimeRoutingError ||
      error instanceof HermesRuntimeError
    ) {
      return NextResponse.json({ connected: false, error: error.message }, { status: error.status });
    }
    return NextResponse.json({ connected: false, error: "Saad is temporarily unavailable." }, { status: 502 });
  }
}
