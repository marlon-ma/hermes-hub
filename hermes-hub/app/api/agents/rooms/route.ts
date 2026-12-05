import { NextResponse } from "next/server";
import {
  createRoom,
  listRoomMemberOptions,
  listRooms,
  resolveRoomRuntime,
  RoomError,
  type RoomWorkspace,
} from "@/lib/hermes/agent-rooms";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { crossOriginBlocked } from "@/lib/hermes/rate-limit";
import { HermesRuntimeError } from "@/lib/hermes/runtime-client";

const WORKSPACES = new Set<RoomWorkspace>(["personal", "company"]);
const AGENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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
  return NextResponse.json({ error: "Rooms are not available right now." }, { status: 502 });
}

/** GET /api/agents/rooms?workspace= — rooms hosted on the user's runtime, plus who could join one. */
export async function GET(request: Request) {
  try {
    const workspace = workspaceOf(request);
    if (!workspace) return NextResponse.json({ error: "A valid workspace is required." }, { status: 400 });
    const identity = await requireDashboardIdentity();
    const runtime = await resolveRoomRuntime(identity, workspace);
    const [rooms, members] = await Promise.all([
      listRooms(runtime.target),
      listRoomMemberOptions(identity, runtime.runtimeId),
    ]);
    return NextResponse.json({ rooms, members });
  } catch (error) {
    return failure(error);
  }
}

/** POST /api/agents/rooms?workspace= { name, agentIds[] } — open a room with 2–6 of the user's agents. */
export async function POST(request: Request) {
  try {
    if (crossOriginBlocked(request)) {
      return NextResponse.json({ error: "Cross-origin request rejected." }, { status: 403 });
    }
    const workspace = workspaceOf(request);
    if (!workspace) return NextResponse.json({ error: "A valid workspace is required." }, { status: 400 });
    const body = await request.json().catch(() => null) as { name?: unknown; agentIds?: unknown } | null;
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    const agentIds = Array.isArray(body?.agentIds) ? body.agentIds.filter((id): id is string => typeof id === "string" && AGENT_ID.test(id)) : [];
    if (!name) return NextResponse.json({ error: "Give the room a name." }, { status: 400 });
    const identity = await requireDashboardIdentity();
    const runtime = await resolveRoomRuntime(identity, workspace);
    const options = await listRoomMemberOptions(identity, runtime.runtimeId);
    const chosen = options.filter((option) => agentIds.includes(option.agentId));
    if (chosen.length !== new Set(agentIds).size) {
      return NextResponse.json({ error: "Every member must be one of your agents on this runtime." }, { status: 400 });
    }
    const room = await createRoom(runtime.target, { name, members: chosen });
    return NextResponse.json({ room }, { status: 201 });
  } catch (error) {
    return failure(error);
  }
}
