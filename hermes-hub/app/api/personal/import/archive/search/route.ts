import { NextResponse, type NextRequest } from "next/server";
import { ConnectionBrokerError, runPrivateConnection } from "@/lib/hermes/connection-broker";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import { PersonalImportError } from "@/lib/hermes/personal-import";

export const runtime = "nodejs";

export type PersonalArchiveSearchHit = {
  convId: string;
  role: string;
  snippet: string;
  source: string;
  title: string;
  ts: string | null;
};

/**
 * GET /api/personal/import/archive/search?q=…&limit=… — full-text search over
 * the caller's imported chat archive.
 *
 * Same hub→container mechanism as every personal connection operation: the
 * loopback connection broker resolves the caller's own personal runtime and
 * runs `python3 -m personal_import search` inside that container (provider
 * "personal_import" in HermesRuntime.run_connection).
 */
export async function GET(request: NextRequest) {
  try {
    const identity = await requireDashboardIdentity();
    const query = (request.nextUrl.searchParams.get("q") ?? "").trim();
    if (!query || query.length > 200) {
      return NextResponse.json({ error: "Enter a search of 1–200 characters." }, { status: 400 });
    }
    const rawLimit = request.nextUrl.searchParams.get("limit");
    const limit = rawLimit === null ? 20 : Number.parseInt(rawLimit, 10);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      return NextResponse.json({ error: "limit must be between 1 and 50." }, { status: 400 });
    }

    const result = await runPrivateConnection({
      identity,
      kind: "personal",
      operation: "search",
      provider: "personal_import",
      request: { limit, query },
      workspaceMode: "personal",
    });
    const rows = Array.isArray(result.results) ? result.results : [];
    const results: PersonalArchiveSearchHit[] = rows
      .filter((row): row is Record<string, unknown> => !!row && typeof row === "object")
      .map((row) => ({
        convId: typeof row.conv_id === "string" ? row.conv_id : "",
        role: typeof row.role === "string" ? row.role : "",
        snippet: typeof row.snippet === "string" ? row.snippet : "",
        source: typeof row.source === "string" ? row.source : "",
        title: typeof row.title === "string" ? row.title : "",
        ts: typeof row.ts === "string" ? row.ts : null,
      }));
    return NextResponse.json({ results });
  } catch (error) {
    if (
      error instanceof DashboardAuthError ||
      error instanceof PersonalImportError ||
      error instanceof ConnectionBrokerError
    ) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Archive search is temporarily unavailable." }, { status: 502 });
  }
}
