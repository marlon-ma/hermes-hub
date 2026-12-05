import { NextResponse } from "next/server";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import { ensureHqRoom, listOrgRooms } from "@/lib/hermes/org-rooms";

export async function GET() {
  try {
    const identity = await requireDashboardIdentity();
    // The org always has an HQ room to land on; create it on first visit.
    await ensureHqRoom(identity);
    const rooms = await listOrgRooms(identity);
    return NextResponse.json({ rooms });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Rooms are unavailable right now." }, { status: 502 });
  }
}
