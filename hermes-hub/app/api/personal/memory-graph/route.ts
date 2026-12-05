import { NextResponse, type NextRequest } from "next/server";
import { ConnectionBrokerError, runPrivateConnection } from "@/lib/hermes/connection-broker";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import { PersonalImportError } from "@/lib/hermes/personal-import";

export const runtime = "nodejs";

export type MemoryGraphEntity = {
  degree: number;
  id: string;
  importance: number;
  memoryCount: number;
  memoryIds: string[];
  name: string;
  type: string;
};

export type MemoryGraphRelation = {
  confidence: number;
  id: string;
  object: string;
  objectId: string;
  predicate: string;
  strength: number;
  subject: string;
  subjectId: string;
};

export type MemoryGraphPayload = {
  entities: MemoryGraphEntity[];
  memories: { content: string; id: string; importance: number; kind: string }[];
  relations: MemoryGraphRelation[];
};

function toEntity(value: Record<string, unknown>): MemoryGraphEntity | null {
  if (typeof value.id !== "string" || typeof value.name !== "string") return null;
  const ids = Array.isArray(value.memoryIds) ? value.memoryIds.filter((id): id is string => typeof id === "string") : [];
  return {
    degree: Number(value.degree ?? 0),
    id: value.id,
    importance: Number(value.importance ?? 1),
    memoryCount: Number(value.memoryCount ?? 0),
    memoryIds: ids,
    name: value.name,
    type: String(value.type ?? "other"),
  };
}

function toRelation(value: Record<string, unknown>): MemoryGraphRelation | null {
  if (
    typeof value.id !== "string"
    || typeof value.subjectId !== "string"
    || typeof value.predicate !== "string"
    || typeof value.objectId !== "string"
  ) {
    return null;
  }
  return {
    confidence: Number(value.confidence ?? 1),
    id: value.id,
    object: String(value.object ?? ""),
    objectId: value.objectId,
    predicate: value.predicate,
    strength: Number(value.strength ?? 1),
    subject: String(value.subject ?? ""),
    subjectId: value.subjectId,
  };
}

/**
 * GET /api/personal/memory-graph
 *
 * The entity-relation view of distilled memory, read straight from the
 * owner's private container through the loopback broker (personal_import
 * graph). Like /api/personal/memories, nothing is mirrored to Supabase.
 */
export async function GET(request: NextRequest) {
  try {
    const identity = await requireDashboardIdentity();
    void request;
    const result = await runPrivateConnection({
      identity,
      kind: "personal",
      operation: "graph",
      provider: "personal_import",
      request: {},
      workspaceMode: "personal",
    });
    const entities = Array.isArray((result as { entities?: unknown } | null)?.entities)
      ? ((result as { entities: unknown[] }).entities as Record<string, unknown>[])
        .map(toEntity)
        .filter((entity): entity is MemoryGraphEntity => entity !== null)
      : [];
    const relations = Array.isArray((result as { relations?: unknown } | null)?.relations)
      ? ((result as { relations: unknown[] }).relations as Record<string, unknown>[])
        .map(toRelation)
        .filter((relation): relation is MemoryGraphRelation => relation !== null)
      : [];
    const memories = Array.isArray((result as { memories?: unknown } | null)?.memories)
      ? ((result as { memories: unknown[] }).memories as Record<string, unknown>[])
        .map((row) => ({
          content: String(row.content ?? ""),
          id: String(row.id ?? ""),
          importance: Number(row.importance ?? 1),
          kind: String(row.kind ?? "other"),
        }))
        .filter((memory) => memory.id && memory.content)
      : [];
    const payload: MemoryGraphPayload = { entities, memories, relations };
    return NextResponse.json(payload, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    if (
      error instanceof DashboardAuthError
      || error instanceof PersonalImportError
      || error instanceof ConnectionBrokerError
    ) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json(
      { error: "Memory graph could not be loaded from your private runtime." },
      { status: 502 },
    );
  }
}
