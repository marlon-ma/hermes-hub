import { NextResponse } from "next/server";
import { createHash, randomBytes } from "node:crypto";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { recordAuditEvent } from "@/lib/hermes/audit";
import {
  enqueuePersonalOp,
  PersonalRuntimeError,
  TRIGGER_EVENTS_PATTERN,
  TRIGGER_NAME_PATTERN,
} from "@/lib/hermes/personal-runtime";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

function ingressUrl(triggerId: string): string | null {
  const origin = process.env.NEXT_PUBLIC_SITE_URL;
  if (!origin) return null;
  return new URL(`/api/hooks/t/${triggerId}`, origin).toString();
}

/** The caller's event triggers, with worker-reported status and last fire. */
export async function GET() {
  try {
    const identity = await requireDashboardIdentity();
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("personal_triggers")
      .select("id,name,events,instruction,status,error_code,last_fired_at,last_fire_status,created_at")
      .eq("user_id", identity.userId)
      .order("created_at", { ascending: false });
    if (error) throw new PersonalRuntimeError("Triggers are unavailable right now.", 503);
    return NextResponse.json({
      triggers: (data ?? []).map((row) => ({
        id: String(row.id),
        name: String(row.name),
        events: String(row.events ?? ""),
        instruction: String(row.instruction),
        status: row.status as string,
        errorCode: row.error_code ?? null,
        lastFiredAt: row.last_fired_at ?? null,
        lastFireStatus: row.last_fire_status ?? null,
        createdAt: String(row.created_at),
        ingressUrl: ingressUrl(String(row.id)),
      })),
    });
  } catch (error) {
    if (error instanceof DashboardAuthError || error instanceof PersonalRuntimeError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Triggers are unavailable right now." }, { status: 502 });
  }
}

/**
 * Create a trigger: a `hermes webhook subscribe` subscription inside the
 * owner's container plus a Hub ingress URL guarded by a per-trigger secret.
 * The secret is generated here, stored only as a sha256 hash, and returned
 * exactly once in this response.
 */
export async function POST(request: Request) {
  try {
    const identityPromise = requireDashboardIdentity();
    const bodyPromise = request.json() as Promise<Record<string, unknown>>;
    const [identity, body] = await Promise.all([identityPromise, bodyPromise]);

    const name = typeof body.name === "string" ? body.name.trim().toLowerCase() : "";
    const events = typeof body.events === "string" ? body.events.trim().toLowerCase() : "";
    const instruction = typeof body.instruction === "string" ? body.instruction.trim() : "";
    if (!TRIGGER_NAME_PATTERN.test(name)) {
      return NextResponse.json(
        { error: "Trigger names are 2-48 lowercase letters, digits, and dashes." },
        { status: 400 },
      );
    }
    if (!TRIGGER_EVENTS_PATTERN.test(events)) {
      return NextResponse.json({ error: "Event filters look invalid." }, { status: 400 });
    }
    if (instruction.length < 1 || instruction.length > 4000) {
      return NextResponse.json(
        { error: "Tell Saad what to do when this fires (under 4000 characters)." },
        { status: 400 },
      );
    }

    const secret = randomBytes(24).toString("base64url");
    const secretHash = createHash("sha256").update(secret).digest("hex");

    const supabase = await createClient();
    const { data, error } = await supabase
      .from("personal_triggers")
      .insert({
        organization_id: identity.organizationId,
        user_id: identity.userId,
        name,
        events,
        instruction,
        secret_hash: secretHash,
      })
      .select("id")
      .single();
    if (error) {
      if (error.code === "23505") {
        return NextResponse.json({ error: "You already have a trigger with that name." }, { status: 409 });
      }
      if (error.message?.includes("not ready")) {
        return NextResponse.json({ error: "Your Personal Saad is not ready yet." }, { status: 409 });
      }
      return NextResponse.json({ error: "The trigger could not be created." }, { status: 502 });
    }
    const triggerId = String(data.id);

    try {
      await enqueuePersonalOp(supabase, identity, {
        opKind: "trigger_create",
        platform: "webhook",
        request: { trigger_id: triggerId, name, events, instruction },
      });
    } catch (opError) {
      // Roll the definition back rather than leaving a trigger that will
      // never be provisioned; the owner can simply retry.
      await supabase.from("personal_triggers").delete().eq("id", triggerId);
      throw opError;
    }

    void recordAuditEvent({
      actorId: identity.userId,
      actorType: "user",
      eventType: "trigger.created",
      metadata: { events, name },
      objectId: triggerId,
      objectType: "personal_trigger",
      organizationId: identity.organizationId,
      subjectUserId: identity.userId,
    });
    return NextResponse.json(
      { id: triggerId, ingressUrl: ingressUrl(triggerId), secret, status: "pending" },
      { status: 201 },
    );
  } catch (error) {
    if (error instanceof DashboardAuthError || error instanceof PersonalRuntimeError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }
    return NextResponse.json({ error: "The trigger could not be created." }, { status: 502 });
  }
}
