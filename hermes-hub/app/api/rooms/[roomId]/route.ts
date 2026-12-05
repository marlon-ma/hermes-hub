import { NextResponse } from "next/server";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import { getOrgRoom, getOrgRoomMessages } from "@/lib/hermes/org-rooms";

const ROOM_ID = /^[a-zA-Z0-9_-]{1,80}$/;

export async function GET(
  _request: Request,
  context: { params: Promise<{ roomId: string }> },
) {
  try {
    const identity = await requireDashboardIdentity();
    const { roomId } = await context.params;
    if (!ROOM_ID.test(roomId)) {
      return NextResponse.json({ error: "Invalid room id." }, { status: 400 });
    }
    const room = await getOrgRoom(identity, roomId);
    if (!room) return NextResponse.json({ error: "Room not found." }, { status: 404 });
    const messages = await getOrgRoomMessages(identity, roomId);
    return NextResponse.json({ messages, room });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "The room could not be loaded." }, { status: 502 });
  }
}
