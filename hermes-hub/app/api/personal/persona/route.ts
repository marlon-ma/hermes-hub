import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { recordAuditEvent } from "@/lib/hermes/audit";
import {
  enqueuePersonalOp,
  listRecentPersonalOps,
  PersonalRuntimeError,
  resolvePersonalRuntimeId,
} from "@/lib/hermes/personal-runtime";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

const SOUL_MAX_CHARS = 65536;

/**
 * SOUL.md, mirrored out of the owner's container by the worker. `soulContent`
 * is null until the first mirror pass lands (worker cadence ≤ 10 minutes, plus
 * immediately after every soul_write).
 */
export async function GET() {
  try {
    const identity = await requireDashboardIdentity();
    const runtimeId = await resolvePersonalRuntimeId(identity);
    if (!runtimeId) {
      return NextResponse.json({ runtimeReady: false, soulContent: null, soulUpdatedAt: null, syncedAt: null, pendingWrite: false });
    }
    const supabase = await createClient();
    const [{ data, error }, ops] = await Promise.all([
      supabase
        .from("personal_persona_state")
        .select("soul_content,soul_updated_at,synced_at")
        .eq("runtime_id", runtimeId)
        .maybeSingle(),
      listRecentPersonalOps(identity),
    ]);
    if (error) throw new PersonalRuntimeError("Persona state is unavailable right now.", 503);
    const pendingWrite = ops.some(
      (op) => op.opKind === "soul_write" && (op.status === "queued" || op.status === "running"),
    );
    return NextResponse.json({
      runtimeReady: true,
      soulContent: data?.soul_content ?? null,
      soulUpdatedAt: data?.soul_updated_at ?? null,
      syncedAt: data?.synced_at ?? null,
      pendingWrite,
    });
  } catch (error) {
    if (error instanceof DashboardAuthError || error instanceof PersonalRuntimeError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Persona state is unavailable right now." }, { status: 502 });
  }
}

/**
 * Rewrite SOUL.md. The worker keeps a timestamped backup next to the file, and
 * the gateway re-reads SOUL.md on every message, so the change is live without
 * a restart.
 */
export async function PUT(request: Request) {
  try {
    const identityPromise = requireDashboardIdentity();
    const bodyPromise = request.json() as Promise<Record<string, unknown>>;
    const [identity, body] = await Promise.all([identityPromise, bodyPromise]);

    const content = typeof body.content === "string" ? body.content : "";
    if (!content.trim()) {
      return NextResponse.json({ error: "Saad's soul cannot be empty — write something." }, { status: 400 });
    }
    if (content.length > SOUL_MAX_CHARS) {
      return NextResponse.json({ error: "SOUL.md is limited to 64 KB." }, { status: 413 });
    }

    const supabase = await createClient();
    const opId = await enqueuePersonalOp(supabase, identity, {
      opKind: "soul_write",
      request: { content },
    });
    // Metadata only — never the persona text itself.
    void recordAuditEvent({
      actorId: identity.userId,
      actorType: "user",
      eventType: "persona.soul_updated",
      metadata: { bytes: content.length },
      objectId: opId,
      objectType: "personal_persona",
      organizationId: identity.organizationId,
      subjectUserId: identity.userId,
    });
    return NextResponse.json({ opId, status: "queued" }, { status: 202 });
  } catch (error) {
    if (error instanceof DashboardAuthError || error instanceof PersonalRuntimeError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }
    return NextResponse.json({ error: "The persona change could not be queued." }, { status: 502 });
  }
}
