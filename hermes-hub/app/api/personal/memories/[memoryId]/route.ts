import { NextResponse, type NextRequest } from "next/server";
import { ConnectionBrokerError, runPrivateConnection } from "@/lib/hermes/connection-broker";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import { PersonalImportError } from "@/lib/hermes/personal-import";

const MEMORY_ID = /^[0-9a-fA-F-]{36}$/;
const KINDS = new Set(["fact", "preference", "decision", "project", "other"]);

/**
 * PATCH /api/personal/memories/[memoryId] — owner edit of one distilled
 * memory (content / kind / importance). DELETE removes it.
 *
 * Writes go through the loopback connection broker into the owner's private
 * container (personal_import memorydb), never through Supabase — the memory
 * stays inside the personal trust domain.
 */

async function params(request: NextRequest, context: { params: Promise<{ memoryId: string }> }) {
  const identityPromise = requireDashboardIdentity();
  const [{ memoryId }, identity] = await Promise.all([context.params, identityPromise]);
  if (!MEMORY_ID.test(memoryId)) {
    return { error: "Invalid memory id." };
  }
  return { identity, memoryId };
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ memoryId: string }> },
) {
  try {
    const resolved = await params(request, context);
    if (!resolved.identity) return NextResponse.json({ error: resolved.error }, { status: 400 });
    const { identity, memoryId } = resolved;

    const body = (await request.json()) as Record<string, unknown>;
    const content = typeof body.content === "string" ? body.content.trim() : "";
    const kind = typeof body.kind === "string" ? body.kind.trim() : "";
    const importance = body.importance;
    const hidden = body.hidden;

    if (content && content.length > 2000) {
      return NextResponse.json({ error: "Memory content is too long." }, { status: 400 });
    }
    if (kind && !KINDS.has(kind)) {
      return NextResponse.json({ error: "Invalid memory kind." }, { status: 400 });
    }
    if (importance !== undefined && importance !== null) {
      if (
        typeof importance !== "number" ||
        !Number.isInteger(importance) ||
        importance < 0 ||
        importance > 3
      ) {
        return NextResponse.json({ error: "Importance must be 0–3." }, { status: 400 });
      }
    }
    if (hidden !== undefined && typeof hidden !== "boolean") {
      return NextResponse.json({ error: "hidden must be a boolean." }, { status: 400 });
    }
    if (!content && !kind && importance === undefined && hidden === undefined) {
      return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
    }

    const result = await runPrivateConnection({
      identity,
      kind: "personal",
      operation: "memory_update",
      provider: "personal_import",
      request: {
        memory_id: memoryId,
        ...(content ? { content } : {}),
        ...(kind ? { kind } : {}),
        ...(importance !== undefined && importance !== null ? { importance } : {}),
        ...(hidden !== undefined ? { status: hidden ? "hidden" : "approved" } : {}),
      },
      workspaceMode: "personal",
    });
    const memory = (result as { memory_update?: unknown }).memory_update;
    if (!memory || typeof memory !== "object") {
      return NextResponse.json({ error: "Memory could not be updated." }, { status: 502 });
    }
    return NextResponse.json({ memory });
  } catch (error) {
    if (
      error instanceof DashboardAuthError ||
      error instanceof PersonalImportError ||
      error instanceof ConnectionBrokerError
    ) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Memory could not be updated." }, { status: 502 });
  }
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ memoryId: string }> },
) {
  try {
    const resolved = await params(request, context);
    if (!resolved.identity) return NextResponse.json({ error: resolved.error }, { status: 400 });
    const { identity, memoryId } = resolved;

    const result = await runPrivateConnection({
      identity,
      kind: "personal",
      operation: "memory_delete",
      provider: "personal_import",
      request: { memory_id: memoryId },
      workspaceMode: "personal",
    });
    const deleted = (result as { memory_delete?: { deleted?: boolean } }).memory_delete;
    if (!deleted?.deleted) {
      return NextResponse.json({ error: "Memory could not be deleted." }, { status: 502 });
    }
    return NextResponse.json({ deleted: true });
  } catch (error) {
    if (
      error instanceof DashboardAuthError ||
      error instanceof PersonalImportError ||
      error instanceof ConnectionBrokerError
    ) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Memory could not be deleted." }, { status: 502 });
  }
}
