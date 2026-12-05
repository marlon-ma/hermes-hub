import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// The DB caps a break-glass window at one hour (see the expires_at check on
// privacy_access_requests). We always ask for the full hour; the subject can
// end it sooner by revoking their approval.
const WINDOW_MS = 60 * 60 * 1000;

/**
 * A security admin files a time-boxed request to enter another employee's
 * private workspace. Authorization is enforced by the table's RLS insert policy
 * (org security_admin, requester = caller, subject != caller); the checks here
 * only turn the constraints the caller can hit into legible messages.
 */
export async function POST(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    const body = (await request.json()) as Record<string, unknown>;

    const subject = typeof body.subject === "string" ? body.subject.trim() : "";
    const workspaceMode =
      body.workspace_mode === "company" || body.workspace_mode === "personal" ? body.workspace_mode : null;
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    const ticketReference =
      typeof body.ticket_reference === "string" && body.ticket_reference.trim()
        ? body.ticket_reference.trim()
        : null;

    if (!workspaceMode) {
      return NextResponse.json({ error: "Choose the company or personal workspace." }, { status: 400 });
    }
    if (reason.length < 20 || reason.length > 1000) {
      return NextResponse.json({ error: "The reason must be between 20 and 1000 characters." }, { status: 400 });
    }
    if (ticketReference && (ticketReference.length < 3 || ticketReference.length > 120)) {
      return NextResponse.json({ error: "A ticket reference must be 3–120 characters." }, { status: 400 });
    }
    if (!subject) {
      return NextResponse.json({ error: "Enter the subject's user id." }, { status: 400 });
    }
    if (!UUID.test(subject)) {
      return NextResponse.json(
        {
          error: subject.includes("@")
            ? "Email lookup isn't available yet — paste the subject's user id."
            : "The subject must be a valid user id.",
        },
        { status: 400 },
      );
    }
    // The DB enforces this too, but a caller-side check gives a plain message
    // instead of a bare constraint violation.
    if (subject === identity.userId) {
      return NextResponse.json(
        { error: "You can't file emergency access to your own workspace." },
        { status: 400 },
      );
    }

    const expiresAt = new Date(Date.now() + WINDOW_MS).toISOString();

    const supabase = await createClient();
    const { data, error } = await supabase
      .from("privacy_access_requests")
      .insert({
        organization_id: identity.organizationId,
        subject_user_id: subject,
        requester_user_id: identity.userId,
        workspace_mode: workspaceMode,
        requested_scopes: [`${workspaceMode}.workspace.read`],
        reason,
        ticket_reference: ticketReference,
        expires_at: expiresAt,
      })
      .select("id,status,expires_at")
      .single();

    if (error || !data) {
      // The insert policy requires the caller to be an org security_admin acting
      // on behalf of someone else; a rejected write means one of those failed.
      return NextResponse.json(
        { error: "Only security admins can file emergency access, and only for another employee." },
        { status: 403 },
      );
    }
    return NextResponse.json({ request: data }, { status: 201 });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }
    return NextResponse.json({ error: "Emergency access request could not be filed." }, { status: 502 });
  }
}
