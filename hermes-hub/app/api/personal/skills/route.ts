import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { recordAuditEvent } from "@/lib/hermes/audit";
import {
  enqueuePersonalOp,
  listRecentPersonalOps,
  PersonalRuntimeError,
  resolvePersonalRuntimeId,
  SKILL_ID_PATTERN,
  SKILL_NAME_PATTERN,
} from "@/lib/hermes/personal-runtime";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

/** The worker-mirrored skill inventory for the caller's personal runtime. */
export async function GET() {
  try {
    const identity = await requireDashboardIdentity();
    const runtimeId = await resolvePersonalRuntimeId(identity);
    if (!runtimeId) {
      return NextResponse.json({ runtimeReady: false, skills: [], syncedAt: null, pendingOps: [] });
    }
    const supabase = await createClient();
    const [{ data, error }, ops] = await Promise.all([
      supabase
        .from("personal_skills_mirror")
        .select("name,description,category,source,enabled,synced_at")
        .eq("runtime_id", runtimeId)
        .order("name"),
      listRecentPersonalOps(identity),
    ]);
    if (error) throw new PersonalRuntimeError("The skill inventory is unavailable right now.", 503);
    const rows = data ?? [];
    return NextResponse.json({
      runtimeReady: true,
      skills: rows.map((row) => ({
        name: String(row.name),
        description: row.description ?? null,
        category: row.category ?? null,
        source: row.source as "builtin" | "hub" | "local",
        enabled: Boolean(row.enabled),
      })),
      syncedAt: rows.length ? String(rows[0].synced_at) : null,
      pendingOps: ops.filter(
        (op) => (op.opKind === "skill_toggle" || op.opKind === "skill_install")
          && (op.status === "queued" || op.status === "running"),
      ),
    });
  } catch (error) {
    if (error instanceof DashboardAuthError || error instanceof PersonalRuntimeError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "The skill inventory is unavailable right now." }, { status: 502 });
  }
}

/**
 * `toggle` flips a skill's enabled state (config.yaml `skills.disabled`, new
 * sessions pick it up). `install` runs `hermes skills install <id>` in the
 * owner's container; the enable checkbox contract ("I reviewed this skill")
 * is enforced client-side and recorded here in the audit rail.
 */
export async function POST(request: Request) {
  try {
    const identityPromise = requireDashboardIdentity();
    const bodyPromise = request.json() as Promise<Record<string, unknown>>;
    const [identity, body] = await Promise.all([identityPromise, bodyPromise]);
    const supabase = await createClient();

    if (body.action === "toggle") {
      const name = typeof body.name === "string" ? body.name : "";
      const enabled = body.enabled;
      if (!SKILL_NAME_PATTERN.test(name) || typeof enabled !== "boolean") {
        return NextResponse.json({ error: "Invalid skill toggle." }, { status: 400 });
      }
      if (enabled && body.reviewed !== true) {
        return NextResponse.json(
          { error: "Confirm you reviewed this skill before enabling it." },
          { status: 400 },
        );
      }
      const opId = await enqueuePersonalOp(supabase, identity, {
        opKind: "skill_toggle",
        request: { name, enabled },
      });
      void recordAuditEvent({
        actorId: identity.userId,
        actorType: "user",
        eventType: enabled ? "skill.enabled" : "skill.disabled",
        metadata: { skill: name, reviewed: body.reviewed === true },
        objectId: opId,
        objectType: "personal_skill",
        organizationId: identity.organizationId,
        subjectUserId: identity.userId,
      });
      return NextResponse.json({ opId, status: "queued" }, { status: 202 });
    }

    if (body.action === "install") {
      const skillId = typeof body.skillId === "string" ? body.skillId.trim() : "";
      if (!SKILL_ID_PATTERN.test(skillId) || skillId.includes("..")) {
        return NextResponse.json({ error: "Invalid skill id." }, { status: 400 });
      }
      if (body.reviewed !== true) {
        return NextResponse.json(
          { error: "Confirm you reviewed this skill before installing it." },
          { status: 400 },
        );
      }
      const opId = await enqueuePersonalOp(supabase, identity, {
        opKind: "skill_install",
        request: { skill_id: skillId },
      });
      void recordAuditEvent({
        actorId: identity.userId,
        actorType: "user",
        eventType: "skill.install_requested",
        metadata: { skill: skillId },
        objectId: opId,
        objectType: "personal_skill",
        organizationId: identity.organizationId,
        subjectUserId: identity.userId,
      });
      return NextResponse.json({ opId, status: "queued" }, { status: 202 });
    }

    return NextResponse.json({ error: "Unsupported skill action." }, { status: 400 });
  } catch (error) {
    if (error instanceof DashboardAuthError || error instanceof PersonalRuntimeError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }
    return NextResponse.json({ error: "The skill change could not be queued." }, { status: 502 });
  }
}
