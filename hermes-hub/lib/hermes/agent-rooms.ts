import "server-only";

import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { callRuntimeGroups, RuntimeGroupsError } from "@/lib/hermes/runtime-client";
import { resolveAuthorizedRuntime, RuntimeRoutingError } from "@/lib/hermes/runtime-target";
import { createClient } from "@/lib/supabase/server";

/**
 * Hosted rooms ("group chats") the way upstream v0.21 runs them: a room lives
 * on one gateway, its members are profiles on that gateway, and the gateway
 * drives the discussion (2–6 members, bounded rounds, @user escalation). The
 * Hub reaches the room through the REST mirror our runtime patch adds
 * (`POST /v1/groups/{method}`), so everything here is thin: resolve the
 * runtime the signed-in user may drive, translate Hub agents into the member
 * roster the gateway validates, and pass the rest through.
 */

export type RoomWorkspace = "personal" | "company";

export type RoomMemberOption = {
  agentId: string;
  displayName: string;
  profile: string;
  slug: string;
};

export type RoomSummary = {
  roomId: string;
  name: string;
  status: string;
  members: { memberId: string; profile: string; handle: string; displayName: string }[];
  latestSeq: number | null;
  createdAt: number | null;
  disbanded: boolean;
};

export type RoomEvent = {
  seq: number;
  eventId: string;
  kind: string;
  actor: { kind?: string; id?: string };
  payload: Record<string, unknown>;
  createdAt: number;
};

const PROFILE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ROOM_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const ROOM_THREAD = "main";

export class RoomError extends Error {
  constructor(message: string, public readonly status: number, public readonly code = "room_error") {
    super(message);
    this.name = "RoomError";
  }
}

export function isRoomId(value: unknown): value is string {
  return typeof value === "string" && ROOM_ID.test(value);
}

export async function resolveRoomRuntime(identity: DashboardIdentity, workspace: RoomWorkspace) {
  try {
    return await resolveAuthorizedRuntime(identity, workspace);
  } catch (error) {
    if (error instanceof RuntimeRoutingError) throw new RoomError(error.message, error.status, "runtime");
    throw error;
  }
}

/** Agents the user could seat in a room on this runtime: their own active
 *  installations that run in a real profile (the gateway only knows profiles). */
export async function listRoomMemberOptions(identity: DashboardIdentity, runtimeId: string): Promise<RoomMemberOption[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("agent_installations")
    .select("agent_definition_id,display_name,profile,status,agent_definitions(slug)")
    .eq("organization_id", identity.organizationId)
    .eq("owner_user_id", identity.userId)
    .eq("runtime_id", runtimeId)
    .eq("status", "active")
    .neq("profile", "default")
    .order("display_name");
  const options: RoomMemberOption[] = [];
  for (const row of (data ?? []) as Array<{
    agent_definition_id: string;
    display_name: string;
    profile: string;
    agent_definitions: { slug: string } | { slug: string }[] | null;
  }>) {
    if (!PROFILE.test(row.profile)) continue;
    const definition = Array.isArray(row.agent_definitions) ? row.agent_definitions[0] : row.agent_definitions;
    options.push({
      agentId: row.agent_definition_id,
      displayName: row.display_name,
      profile: row.profile,
      slug: definition?.slug ?? row.profile,
    });
  }
  return options;
}

function member(value: unknown): RoomSummary["members"][number] | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const profile = typeof row.profile === "string" ? row.profile : "";
  if (!profile) return null;
  return {
    memberId: typeof row.member_id === "string" ? row.member_id : profile,
    profile,
    handle: typeof row.handle === "string" ? row.handle : profile,
    displayName: typeof row.display_name === "string" && row.display_name ? row.display_name : profile,
  };
}

export function roomSummary(value: unknown): RoomSummary | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const roomId = typeof row.room_id === "string" ? row.room_id : null;
  if (!roomId) return null;
  const members = Array.isArray(row.members) ? row.members.map(member).filter((entry): entry is NonNullable<typeof entry> => entry !== null) : [];
  return {
    roomId,
    name: typeof row.name === "string" && row.name ? row.name : roomId,
    status: typeof row.status === "string" ? row.status : (row.disbanded_at ? "disbanded" : "active"),
    members,
    latestSeq: typeof row.latest_seq === "number" ? row.latest_seq : null,
    createdAt: typeof row.created_at === "number" ? row.created_at : null,
    disbanded: Boolean(row.disbanded_at) || row.status === "disbanded",
  };
}

export function roomEvent(value: unknown): RoomEvent | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (typeof row.seq !== "number" || typeof row.kind !== "string") return null;
  return {
    seq: row.seq,
    eventId: typeof row.event_id === "string" ? row.event_id : `seq-${row.seq}`,
    kind: row.kind,
    actor: row.actor && typeof row.actor === "object" ? row.actor as RoomEvent["actor"] : {},
    payload: row.payload && typeof row.payload === "object" ? row.payload as Record<string, unknown> : {},
    createdAt: typeof row.created_at === "number" ? row.created_at : 0,
  };
}

type Target = Awaited<ReturnType<typeof resolveAuthorizedRuntime>>["target"];

async function groups(target: Target, method: Parameters<typeof callRuntimeGroups>[0]["method"], params: Record<string, unknown>) {
  try {
    return await callRuntimeGroups({ method, params, target });
  } catch (error) {
    if (error instanceof RuntimeGroupsError) {
      const status = error.status === 503 ? 503 : error.status === 404 ? 404 : error.status === 400 ? 400 : 409;
      throw new RoomError(error.message, status, error.code);
    }
    throw error;
  }
}

export async function listRooms(target: Target): Promise<RoomSummary[]> {
  const result = await groups(target, "list", { limit: 50, offset: 0, include_disbanded: false });
  const rows = Array.isArray(result.rooms) ? result.rooms : [];
  return rows.map(roomSummary).filter((room): room is RoomSummary => room !== null);
}

export async function createRoom(
  target: Target,
  input: { name: string; members: RoomMemberOption[] },
): Promise<RoomSummary> {
  const name = input.name.trim();
  if (name.length < 1 || name.length > 80) throw new RoomError("A room name of 1–80 characters is required.", 400, "invalid_name");
  if (input.members.length < 2 || input.members.length > 6) {
    throw new RoomError("Pick between 2 and 6 agents for a room.", 400, "invalid_members");
  }
  const roomId = `room-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const result = await groups(target, "create", {
    room_id: roomId,
    name,
    members: input.members.map((entry) => ({
      member_id: entry.profile,
      profile: entry.profile,
      handle: entry.slug.replace(/[^a-z0-9-]/g, "").slice(0, 63) || entry.profile,
      display_name: entry.displayName.slice(0, 80),
    })),
  });
  const room = roomSummary(result.room);
  if (!room) throw new RoomError("The gateway created the room but returned no state.", 502, "no_room");
  return room;
}

export async function roomState(target: Target, roomId: string): Promise<RoomSummary> {
  const result = await groups(target, "state", { room_id: roomId, include_disbanded: true });
  const room = roomSummary(result.room);
  if (!room) throw new RoomError("Room not found.", 404, "room_not_found");
  return room;
}

export async function roomLog(target: Target, roomId: string, sinceSeq: number): Promise<{ events: RoomEvent[]; cursor: number; latestSeq: number; hasMore: boolean }> {
  const result = await groups(target, "log", { room_id: roomId, since_seq: Math.max(0, sinceSeq), limit: 200, include_disbanded: true });
  const events = (Array.isArray(result.events) ? result.events : []).map(roomEvent).filter((event): event is RoomEvent => event !== null);
  return {
    events,
    cursor: typeof result.cursor === "number" ? result.cursor : sinceSeq,
    latestSeq: typeof result.latest_seq === "number" ? result.latest_seq : sinceSeq,
    hasMore: result.has_more === true,
  };
}

export async function sendToRoom(target: Target, roomId: string, text: string, eventId: string) {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 8_000) throw new RoomError("A message of 1–8000 characters is required.", 400, "invalid_text");
  // Upstream validates the user payload as exactly {text, thread_id}; one
  // thread per room keeps the Hub's view linear (the Desktop threads replies).
  return groups(target, "send", { room_id: roomId, event_id: eventId, payload: { text: trimmed, thread_id: ROOM_THREAD } });
}

export async function stopRoom(target: Target, roomId: string) {
  return groups(target, "stop", { room_id: roomId, cancel_id: `hub-stop-${Date.now().toString(36)}` });
}

export async function disbandRoom(target: Target, roomId: string) {
  return groups(target, "disband", { room_id: roomId });
}

export async function approveInRoom(target: Target, roomId: string, input: { memberId: string; taskId: string; executionGeneration: number; choice: string; requestId: string }) {
  return groups(target, "approve", {
    room_id: roomId,
    member_id: input.memberId,
    task_id: input.taskId,
    execution_generation: input.executionGeneration,
    choice: input.choice,
    request_id: input.requestId,
  });
}
