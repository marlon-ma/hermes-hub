import { parseEmailApprovalEdit, editableEmailApproval } from "@/lib/hermes/email-approval-edit";
import { NextResponse } from "next/server";
import { recordAuditEvent } from "@/lib/hermes/audit";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";
import { syncWorkerApproval } from "@/lib/hermes/approval-sync";
import { resolveAuthorizedRuntime } from "@/lib/hermes/runtime-target";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** A model can reference a proposal, but action details always come from the
 * authenticated record. Never accept preview text or authorization in the UI. */
export async function GET(_request: Request, { params }: { params: Promise<{ approvalId: string }> }) {
  try {
    const identity = await requireDashboardIdentity();
    const { approvalId } = await params;
    if (!UUID.test(approvalId)) return NextResponse.json({ error: "Invalid approval reference." }, { status: 400 });
    const supabase = await createClient();
    const read = () => supabase.from("approvals")
      .select("id,action,payload_summary,status,expires_at,created_at,proposal_ref,runtime_id,email_edit")
      .eq("organization_id", identity.organizationId).eq("user_id", identity.userId)
      .or(`id.eq.${approvalId},proposal_ref.eq.${approvalId}`).maybeSingle();
    let { data, error } = await read();
    if (error) throw error;
    if (!data) {
      // Historical/reconnected views may have missed the live stream. Resolve
      // only the caller's authorized personal runtime, never a client runtime id.
      const owned = await resolveAuthorizedRuntime(identity, "personal").catch(() => null);
      if (owned && await syncWorkerApproval(owned.runtimeId, approvalId)) ({ data, error } = await read());
    }
    if (error) throw error;
    if (!data) return NextResponse.json({ error: "This request is not available yet or no longer exists." }, { status: 404 });
    return NextResponse.json({ approval: data }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    if (error instanceof DashboardAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: "Approval could not be loaded." }, { status: 502 });
  }
}

export async function PATCH(request: Request, { params }: { params: Promise<{ approvalId: string }> }) {
  try {
    const identity = await requireDashboardIdentity();
    const { approvalId } = await params;
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ error: "Invalid approval decision." }, { status: 400 });
    const decision = body.decision === "approved" || body.decision === "denied" ? body.decision : null;
    if (!UUID.test(approvalId) || !decision) return NextResponse.json({ error: "Invalid approval decision." }, { status: 400 });
    const supabase = await createClient();
    const emailEdit = body.emailEdit === undefined ? undefined : parseEmailApprovalEdit(body.emailEdit);
    if (emailEdit === null || (emailEdit && decision !== "approved")) return NextResponse.json({ error: "Check the email recipients, subject and message." }, { status: 400 });
    if (emailEdit) {
      const { data: proposal } = await supabase.from("approvals").select("payload_summary")
        .eq("id", approvalId).eq("organization_id", identity.organizationId).eq("user_id", identity.userId).maybeSingle();
      if (!proposal || !editableEmailApproval(proposal.payload_summary)) return NextResponse.json({ error: "This action does not support email editing." }, { status: 409 });
    }
    const { data, error } = await supabase
      .from("approvals")
      .update({ status: decision, resolved_at: new Date().toISOString(), ...(emailEdit ? { email_edit: emailEdit } : {}) })
      .eq("id", approvalId)
      .eq("organization_id", identity.organizationId)
      .eq("user_id", identity.userId)
      .eq("status", "pending")
      .gt("expires_at", new Date().toISOString())
      .select("id,runtime_id,proposal_ref")
      .maybeSingle();
    if (error || !data) return NextResponse.json({ error: error?.message ?? "This approval is no longer actionable." }, { status: 409 });
    // The decision is already durable. Deliver it now so the immediate chat
    // continuation can consume it; an outage falls back to the recovery lane.
    if (data.runtime_id && data.proposal_ref) await syncWorkerApproval(data.runtime_id, data.proposal_ref);
    void recordAuditEvent({
      actorId: identity.userId,
      actorType: "user",
      eventType: `approval.${decision}`,
      metadata: { resolver: "dashboard", ...(emailEdit ? { emailEdited: true } : {}) },
      objectId: approvalId,
      objectType: "approval",
      organizationId: identity.organizationId,
      subjectUserId: identity.userId,
    });
    return NextResponse.json({ ok: true, status: decision });
  } catch (error) {
    if (error instanceof DashboardAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: "Approval could not be saved." }, { status: 502 });
  }
}
