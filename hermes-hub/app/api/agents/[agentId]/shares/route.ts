import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { redactContent } from "@/lib/hermes/redaction";
import { createClient } from "@/lib/supabase/server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// A grant carries its own authority check in the RPC, so the agentId in the path
// is only validated for shape here.
export async function DELETE(request: Request, { params }: { params: Promise<{ agentId: string }> }) {
  try {
    await requireDashboardIdentity();
    const { agentId } = await params;
    if (!UUID.test(agentId)) return NextResponse.json({ error: "Invalid Agent." }, { status: 400 });
    const body = await request.json() as Record<string, unknown>;
    const grantId = typeof body.grantId === "string" ? body.grantId : "";
    if (!UUID.test(grantId)) return NextResponse.json({ error: "Invalid share." }, { status: 400 });

    const supabase = await createClient();
    const { error } = await supabase.rpc("revoke_agent_share", { target_grant_id: grantId });
    if (error) return NextResponse.json({ error: error.message || "Access could not be removed." }, { status: 403 });
    return NextResponse.json({ revoked: true });
  } catch (error) {
    if (error instanceof DashboardAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof SyntaxError) return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    return NextResponse.json({ error: "Access could not be removed." }, { status: 502 });
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ agentId: string }> }) {
  try {
    await requireDashboardIdentity();
    const { agentId } = await params;
    if (!UUID.test(agentId)) return NextResponse.json({ error: "Invalid Agent." }, { status: 400 });
    const body = await request.json() as Record<string, unknown>;
    const shareAll = body.shareAll === true;
    const email = typeof body.email === "string" ? body.email.trim() : "";
    const role = typeof body.role === "string" ? body.role : "";
    const officeVisibility = typeof body.officeVisibility === "string" ? body.officeVisibility : "";
    const scope = typeof body.scope === "string" ? body.scope : "tasks";
    const confirmedSensitive = body.confirmedSensitive === true;
    if (!shareAll && (!email || email.length > 320)) return NextResponse.json({ error: "Enter a Stack work email." }, { status: 400 });
    // Phase 1 opens tasks. The scope column accepts chat/both for phase 2, but
    // nothing may be granted that the receiver UI cannot honor yet.
    if (scope !== "tasks") {
      return NextResponse.json({ error: "Chat sharing is coming next — start with Tasks." }, { status: 400 });
    }
    // Only the two offered windows are accepted; anything else means "never".
    const expiresInDays = body.expiresInDays === 7 || body.expiresInDays === 30 ? body.expiresInDays : 0;
    const expiresAt = expiresInDays
      ? new Date(Date.now() + expiresInDays * 86_400_000).toISOString()
      : null;

    const supabase = await createClient();
    // Redaction scan, same warning-not-gate shape as conversation sharing:
    // the owner is told what is in their agent's task output before they hand
    // it over. The scan covers mirrored task titles/results; container-side
    // attachment bytes are not readable at share time and stay unshared.
    const [definitionResult, versionResult] = await Promise.all([
      supabase
        .from("agent_definitions")
        .select("slug")
        .eq("id", agentId)
        .maybeSingle(),
      supabase
        .from("agent_versions")
        .select("manifest")
        .eq("agent_definition_id", agentId)
        .eq("review_status", "published")
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle(),
    ]);
    const manifestSlug =
      versionResult.data && typeof versionResult.data.manifest === "object" && versionResult.data.manifest !== null
        ? (versionResult.data.manifest as { slug?: unknown }).slug
        : null;
    const slug = typeof manifestSlug === "string" && manifestSlug.trim()
      ? manifestSlug.trim()
      : typeof definitionResult.data?.slug === "string"
        ? definitionResult.data.slug
        : null;

    const counts: Partial<Record<string, number>> = {};
    let detected = 0;
    let sample: string | null = null;
    if (slug) {
      const { data: tasks } = await supabase
        .from("runtime_agent_tasks")
        .select("title,result")
        .ilike("assignee", slug)
        .neq("status", "archived")
        .limit(200);
      for (const task of tasks ?? []) {
        const scan = redactContent(`${task.title ?? ""}\n${task.result ?? ""}`);
        if (scan.replacements === 0) continue;
        detected += scan.replacements;
        for (const [kind, amount] of Object.entries(scan.counts)) {
          counts[kind] = (counts[kind] ?? 0) + (amount ?? 0);
        }
        if (!sample) sample = `${task.title ?? "Task output"}: ${(task.result ?? "").slice(0, 160)}`;
      }
    }
    if (detected > 0 && !confirmedSensitive) {
      return NextResponse.json({
        error: "Sensitive content was detected in this agent's task output.",
        sensitive: { detected, counts, sample },
      }, { status: 409 });
    }

    const { data, error } = await supabase.rpc("share_agent_definition_with_expiry", {
      target_definition_id: agentId,
      target_email: email,
      target_expires_at: expiresAt,
      target_office_visibility: officeVisibility,
      target_role: role,
      target_share_all: shareAll,
      target_scope: scope,
      target_sensitive_detected: detected > 0,
      target_redaction_summary: { detected, counts, sample },
    });
    if (error || !data) return NextResponse.json({ error: error?.message || "Sharing could not be updated." }, { status: 403 });
    return NextResponse.json({ grantId: data });
  } catch (error) {
    if (error instanceof DashboardAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof SyntaxError) return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    return NextResponse.json({ error: "Sharing could not be updated." }, { status: 502 });
  }
}
