import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { getCustomerSupportInbox, IntercomSupportError } from "@/lib/intercom/customer-support";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    // Match /support and its analysis API: the shared inbox contains customer
    // names and message previews, so ordinary workspace membership is not enough.
    if (identity.role !== "admin" && identity.role !== "security_admin") {
      return NextResponse.json({ error: "Not found." }, { status: 404 });
    }
    return NextResponse.json(await getCustomerSupportInbox(request.signal), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    if (error instanceof DashboardAuthError || error instanceof IntercomSupportError) {
      return NextResponse.json(
        { connected: false, error: error.message },
        { status: error.status },
      );
    }
    return NextResponse.json(
      { connected: false, error: "Customer Support is temporarily unavailable." },
      { status: 502 },
    );
  }
}
