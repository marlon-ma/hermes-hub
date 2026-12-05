import { NextResponse } from "next/server";
import { ConnectionBrokerError, runPrivateConnection } from "@/lib/hermes/connection-broker";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import { PersonalImportError } from "@/lib/hermes/personal-import";

export const runtime = "nodejs";

/**
 * GET /api/personal/import/archive/conversations/[convId] — one archived
 * conversation with its ordered messages, for the distilled-memory "view
 * source" affordance. Runs through the loopback connection broker like
 * archive search.
 */
export async function GET(
  _request: Request,
  context: { params: Promise<{ convId: string }> },
) {
  try {
    const identity = await requireDashboardIdentity();
    const { convId } = await context.params;
    if (!/^[0-9a-fA-F-]{32,40}$/.test(convId)) {
      return NextResponse.json({ error: "Invalid conversation id." }, { status: 400 });
    }
    const result = await runPrivateConnection({
      identity,
      kind: "personal",
      operation: "conversation",
      provider: "personal_import",
      request: { conv_id: convId },
      workspaceMode: "personal",
    });
    const conversation =
      result && typeof result === "object" && "conversation" in result
        ? (result as { conversation?: unknown }).conversation
        : null;
    if (!conversation || typeof conversation !== "object") {
      return NextResponse.json({ error: "Conversation not found." }, { status: 404 });
    }
    return NextResponse.json({ conversation });
  } catch (error) {
    if (
      error instanceof DashboardAuthError ||
      error instanceof PersonalImportError ||
      error instanceof ConnectionBrokerError
    ) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json(
      { error: "Conversation could not be loaded." },
      { status: 502 },
    );
  }
}
