import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { browserViewAccessAllowed, browserViewCanControl, browserViewSubject, verifyBrowserViewTicket } from "@/lib/browser-live-view";
import { createAdminClient } from "@/lib/supabase/admin";

/** Server-to-server only. The gateway secret is never a browser credential. */
export async function POST(request: Request) {
  const secret = process.env.BROWSER_LIVEVIEW_SECRET ?? "";
  const supplied = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${secret}`);
  if (secret.length < 32 || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    const body = await request.json() as { ticket?: unknown; subject?: unknown };
    const ticket = typeof body.ticket === "string" ? verifyBrowserViewTicket(body.ticket, secret) : null;
    const subject = typeof body.ticket === "string" ? ticket : browserViewSubject(body.subject);
    if (!subject) return NextResponse.json({ error: "Invalid view authorization" }, { status: 403 });
    const admin = createAdminClient();
    const { data: session, error } = await admin.rpc("authorize_browser_live_view", {
      p_session_id: subject.sid,
      p_user_id: subject.uid,
      p_organization_id: subject.org,
    }).maybeSingle();
    if (error) return NextResponse.json({ error: "View authorization unavailable" }, { status: 503 });
    if (!browserViewAccessAllowed(session, { userId: subject.uid, organizationId: subject.org })) {
      return NextResponse.json({ error: "View authorization expired" }, { status: 403 });
    }
    return NextResponse.json({ subject: { sid: subject.sid, uid: subject.uid, org: subject.org }, providerSessionId: session!.provider_session_id, sessionExpiresAt: session!.expires_at, canControl: browserViewCanControl(session!), ...(ticket ? { ticketExpiresAt: ticket.exp * 1000 } : {}) }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "View authorization unavailable" }, { status: 503 });
  }
}
