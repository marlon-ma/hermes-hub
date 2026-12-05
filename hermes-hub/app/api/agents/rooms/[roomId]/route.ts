import { NextResponse } from "next/server";
import {
  approveInRoom,
  disbandRoom,
  isRoomId,
  resolveRoomRuntime,
  RoomError,
  roomLog,
  roomState,
  sendToRoom,
  stopRoom,
  type RoomWorkspace,
} from "@/lib/hermes/agent-rooms";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { crossOriginBlocked } from "@/lib/hermes/rate-limit";
import { HermesRuntimeError } from "@/lib/hermes/runtime-client";

const WORKSPACES = new Set<RoomWorkspace>(["personal", "company"]);
const EVENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;

function workspaceOf(request: Request): RoomWorkspace | null {
  const value = new URL(request.url).searchParams.get("workspace") ?? "personal";
  return WORKSPACES.has(value as RoomWorkspace) ? value as RoomWorkspace : null;
}

function failure(error: unknown) {
  if (error instanceof RoomError) {
    return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
  }
  if (error instanceof DashboardAuthError || error instanceof HermesRuntimeError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  return NextResponse.json({ error: "The room is not available right now." }, { status: 502 });
}

/** GET /api/agents/rooms/{roomId}?workspace=&since= — room state plus the log after `since`. */
export async function GET(request: Request, context: { params: Promise<{ roomId: string }> }) {
  try {
    const { roomId } = await context.params;
    if (!isRoomId(roomId)) return NextResponse.json({ error: "Invalid room id." }, { status: 400 });
    const workspace = workspaceOf(request);
    if (!workspace) return NextResponse.json({ error: "A valid workspace is required." }, { status: 400 });
    const since = Number.parseInt(new URL(request.url).searchParams.get("since") ?? "0", 10);
    const identity = await requireDashboardIdentity();
    const runtime = await resolveRoomRuntime(identity, workspace);
    const [room, log] = await Promise.all([
      roomState(runtime.target, roomId),
      roomLog(runtime.target, roomId, Number.isFinite(since) && since > 0 ? since : 0),
    ]);
    return NextResponse.json({ room, ...log });
  } catch (error) {
    return failure(error);
  }
}

/**
 * POST /api/agents/rooms/{roomId}?workspace= — one of:
 *   { action: "send", text, eventId }         say something to the room
 *   { action: "stop" }                        cancel the in-flight turns
 *   { action: "disband" }                     close the room
 *   { action: "approve", memberId, taskId, executionGeneration, choice, requestId }
 */
export async function POST(request: Request, context: { params: Promise<{ roomId: string }> }) {
  try {
    if (crossOriginBlocked(request)) {
      return NextResponse.json({ error: "Cross-origin request rejected." }, { status: 403 });
    }
    const { roomId } = await context.params;
    if (!isRoomId(roomId)) return NextResponse.json({ error: "Invalid room id." }, { status: 400 });
    const workspace = workspaceOf(request);
    if (!workspace) return NextResponse.json({ error: "A valid workspace is required." }, { status: 400 });
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    const action = typeof body?.action === "string" ? body.action : "";
    const identity = await requireDashboardIdentity();
    const runtime = await resolveRoomRuntime(identity, workspace);

    if (action === "send") {
      const text = typeof body?.text === "string" ? body.text : "";
      const eventId = typeof body?.eventId === "string" && EVENT_ID.test(body.eventId)
        ? body.eventId
        : `hub-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const result = await sendToRoom(runtime.target, roomId, text, eventId);
      return NextResponse.json({ sent: true, result });
    }
    if (action === "stop") {
      const result = await stopRoom(runtime.target, roomId);
      return NextResponse.json({ stopped: true, result });
    }
    if (action === "disband") {
      const result = await disbandRoom(runtime.target, roomId);
      return NextResponse.json({ disbanded: true, result });
    }
    if (action === "approve") {
      const memberId = typeof body?.memberId === "string" ? body.memberId : "";
      const taskId = typeof body?.taskId === "string" ? body.taskId : "";
      const choice = typeof body?.choice === "string" ? body.choice : "";
      const requestId = typeof body?.requestId === "string" ? body.requestId : "";
      const executionGeneration = typeof body?.executionGeneration === "number" ? body.executionGeneration : 0;
      if (!memberId || !taskId || !choice || !requestId) {
        return NextResponse.json({ error: "memberId, taskId, choice and requestId are required." }, { status: 400 });
      }
      const result = await approveInRoom(runtime.target, roomId, { memberId, taskId, executionGeneration, choice, requestId });
      return NextResponse.json({ approved: true, result });
    }
    return NextResponse.json({ error: "Unsupported room action." }, { status: 400 });
  } catch (error) {
    return failure(error);
  }
}
