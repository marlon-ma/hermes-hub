import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { getPersonalSlackHealth } from "@/lib/hermes/personal-slack";

export const runtime = "nodejs";

/**
 * Relay health for the signed-in owner — the first reader of
 * personal_slack_deliveries' owner-select RLS. Session-authenticated (this
 * path is NOT proxy-exempt, unlike the webhook siblings): it serves the Hub,
 * not Slack.
 */
export async function GET() {
  try {
    const identity = await requireDashboardIdentity();
    const health = await getPersonalSlackHealth(identity);
    if (!health) {
      return NextResponse.json({ error: "Delivery history is unavailable." }, { status: 502 });
    }
    return NextResponse.json(health, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Delivery history is unavailable." }, { status: 502 });
  }
}
