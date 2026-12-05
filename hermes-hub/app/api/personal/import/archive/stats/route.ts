import { NextResponse } from "next/server";
import { ConnectionBrokerError, runPrivateConnection } from "@/lib/hermes/connection-broker";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import { PersonalImportError } from "@/lib/hermes/personal-import";

export const runtime = "nodejs";

/**
 * GET /api/personal/import/archive/stats — per-source totals of the caller's
 * imported chat archive, via the same broker mechanism as search.
 */
export async function GET() {
  try {
    const identity = await requireDashboardIdentity();
    const result = await runPrivateConnection({
      identity,
      kind: "personal",
      operation: "stats",
      provider: "personal_import",
      request: {},
      workspaceMode: "personal",
    });
    const stats =
      result.stats && typeof result.stats === "object" && !Array.isArray(result.stats)
        ? (result.stats as Record<string, unknown>)
        : {};
    return NextResponse.json({
      stats: {
        approxTokens: typeof stats.approx_tokens === "number" ? stats.approx_tokens : 0,
        sources:
          stats.sources && typeof stats.sources === "object" && !Array.isArray(stats.sources)
            ? (stats.sources as Record<string, unknown>)
            : {},
        totalChars: typeof stats.total_chars === "number" ? stats.total_chars : 0,
      },
    });
  } catch (error) {
    if (
      error instanceof DashboardAuthError ||
      error instanceof PersonalImportError ||
      error instanceof ConnectionBrokerError
    ) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Archive stats are temporarily unavailable." }, { status: 502 });
  }
}
