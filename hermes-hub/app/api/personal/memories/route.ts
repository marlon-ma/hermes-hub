import { NextResponse, type NextRequest } from "next/server";
import { ConnectionBrokerError, runPrivateConnection } from "@/lib/hermes/connection-broker";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import { PersonalImportError } from "@/lib/hermes/personal-import";

export const runtime = "nodejs";

export type PersonalMemoryRow = {
  content: string;
  id: string;
  importance: number;
  jobId: string | null;
  kind: string;
  metadata: Record<string, unknown>;
  observedAt: string | null;
  sensitivity: string;
  sourceAnchor: string | null;
  sourceType: string;
  status: string;
};

const KINDS = new Set(["fact", "preference", "decision", "project", "other"]);

function toMemory(row: Record<string, unknown>): PersonalMemoryRow | null {
  if (typeof row.content !== "string" || !row.content) return null;
  return {
    content: row.content,
    id: String(row.id ?? ""),
    importance: Number(row.importance ?? 1),
    jobId: typeof row.job_id === "string" ? row.job_id : null,
    kind: String(row.kind ?? "fact"),
    metadata:
      row.metadata && typeof row.metadata === "object"
        ? (row.metadata as Record<string, unknown>)
        : {},
    observedAt: typeof row.observed_at === "string" ? row.observed_at : null,
    sensitivity: String(row.sensitivity ?? "none"),
    sourceAnchor: typeof row.source_anchor === "string" ? row.source_anchor : null,
    sourceType: String(row.source_type ?? "imported_archive"),
    status: String(row.status ?? "approved"),
  };
}

/**
 * GET /api/personal/memories?kind=…&q=…&limit=…
 *
 * Distilled memories read straight from the owner's private container through
 * the loopback connection broker (personal_import memories) — nothing is
 * mirrored to Supabase, so the data never leaves the personal trust domain.
 */
export async function GET(request: NextRequest) {
  try {
    const identity = await requireDashboardIdentity();
    const kind = (request.nextUrl.searchParams.get("kind") ?? "").trim().toLowerCase();
    const query = (request.nextUrl.searchParams.get("q") ?? "").trim().toLowerCase();
    const status = (request.nextUrl.searchParams.get("status") ?? "approved").trim();
    const rawLimit = request.nextUrl.searchParams.get("limit");
    const limit = rawLimit === null ? 200 : Number.parseInt(rawLimit, 10);
    if (!Number.isInteger(limit) || limit < 1 || limit > 300) {
      return NextResponse.json({ error: "limit must be between 1 and 300." }, { status: 400 });
    }
    if (kind && !KINDS.has(kind)) {
      return NextResponse.json({ error: "Unknown memory kind." }, { status: 400 });
    }
    if (query.length > 200) {
      return NextResponse.json({ error: "Search must be 1–200 characters." }, { status: 400 });
    }

    const result = await runPrivateConnection({
      identity,
      kind: "personal",
      operation: "memories",
      provider: "personal_import",
      request: {},
      workspaceMode: "personal",
    });
    const rows = Array.isArray((result as { memories?: unknown } | null)?.memories)
      ? ((result as { memories: unknown[] }).memories as Record<string, unknown>[])
      : [];
    const memories = rows
      .map(toMemory)
      .filter((memory): memory is PersonalMemoryRow => memory !== null)
      .filter((memory) => (status === "all" ? true : memory.status === status))
      .filter((memory) => (kind ? memory.kind === kind : true))
      .filter((memory) => (query ? memory.content.toLowerCase().includes(query) : true))
      .sort((a, b) => b.importance - a.importance)
      .slice(0, limit);
    return NextResponse.json({ memories });
  } catch (error) {
    if (
      error instanceof DashboardAuthError ||
      error instanceof PersonalImportError ||
      error instanceof ConnectionBrokerError
    ) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json(
      { error: "Memories could not be loaded from your private runtime." },
      { status: 502 },
    );
  }
}
