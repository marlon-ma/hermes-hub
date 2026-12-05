import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { requireJobHuntAccess } from "@/lib/hermes/job-hunt-access";
import { APPLICATION_COLUMNS, POSTING_COLUMNS, toApplication } from "@/lib/hermes/job-hunt";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * PATCH — the owner's two moves on an application: withdraw it, and leave a
 * note. Everything else on the row belongs to the pipeline and is refused by
 * the table's update trigger, so this route only offers what will succeed.
 *
 * Withdrawing an already-sent application does not unsend it — it stops
 * follow-ups and takes the card off the board. The evidence stays.
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ applicationId: string }> },
) {
  try {
    const identity = await requireDashboardIdentity();
    await requireJobHuntAccess(identity);
    const { applicationId } = await params;
    if (!UUID.test(applicationId)) {
      return NextResponse.json({ error: "Unknown application." }, { status: 404 });
    }
    const body = (await request.json()) as Record<string, unknown>;
    const patch: Record<string, unknown> = {};
    if (body.withdraw === true) {
      patch.status = "withdrawn";
      patch.follow_up_at = null;
    }
    if (typeof body.ownerNote === "string") {
      const note = body.ownerNote.trim();
      patch.owner_note = note ? note.slice(0, 4000) : null;
    }
    if (Object.keys(patch).length === 0) {
      return NextResponse.json({ error: "Nothing to change." }, { status: 400 });
    }

    const supabase = await createClient();
    const { data, error } = await supabase
      .from("job_hunt_applications")
      .update(patch)
      .eq("id", applicationId)
      .eq("user_id", identity.userId)
      .select(`${APPLICATION_COLUMNS},job_hunt_postings(${POSTING_COLUMNS})`)
      .maybeSingle();
    if (error) {
      return NextResponse.json({ error: "The application could not be updated." }, { status: 502 });
    }
    if (!data) return NextResponse.json({ error: "Unknown application." }, { status: 404 });
    return NextResponse.json({
      application: toApplication(data as unknown as Record<string, unknown>),
    });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }
    return NextResponse.json({ error: "The application could not be updated." }, { status: 502 });
  }
}
