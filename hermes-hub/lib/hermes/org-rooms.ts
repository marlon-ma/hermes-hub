import "server-only";

import { randomUUID } from "node:crypto";
import { redactContent } from "@/lib/redaction-patterns";
import { previewMode } from "@/lib/hermes/preview";
import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

export type OrgRoom = {
  archivedAt: string | null;
  createdAt: string;
  description: string | null;
  id: string;
  kind: "hq" | "project";
  name: string;
};

export type OrgRoomMessage = {
  content: string;
  createdAt: string;
  errorText: string | null;
  id: string;
  model: string | null;
  role: "user" | "assistant";
  sensitiveDataDetected: boolean;
  status: "complete" | "error" | "stopped" | "streaming";
  updatedAt: string;
};

export type OrgRoomWithMessages = {
  messages: OrgRoomMessage[];
  room: OrgRoom;
};

type RoomRow = {
  archived_at: string | null;
  created_at: string;
  description: string | null;
  id: string;
  kind: "hq" | "project";
  name: string;
};

type MessageRow = {
  content: string;
  created_at: string;
  error_text: string | null;
  id: string;
  model: string | null;
  role: "user" | "assistant";
  sensitive_data_detected: boolean;
  status: "complete" | "error" | "stopped" | "streaming";
  updated_at: string;
};

function mapRoom(row: RoomRow): OrgRoom {
  return {
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    description: row.description,
    id: row.id,
    kind: row.kind,
    name: row.name,
  };
}

function mapMessage(row: MessageRow): OrgRoomMessage {
  return {
    content: row.content,
    createdAt: row.created_at,
    errorText: row.error_text,
    id: row.id,
    model: row.model,
    role: row.role,
    sensitiveDataDetected: row.sensitive_data_detected,
    status: row.status,
    updatedAt: row.updated_at,
  };
}

// ---------------------------------------------------------------------------
// Preview mode: no Supabase on a laptop, so rooms live in process memory,
// seeded with a believable HQ conversation the first time they are touched.
// ---------------------------------------------------------------------------

const previewRooms = new Map<string, OrgRoom>();
const previewMessages = new Map<string, OrgRoomMessage[]>();

function seedPreview() {
  if (previewRooms.size > 0) return;
  const now = Date.now();
  const iso = (offsetMinutes: number) => new Date(now - offsetMinutes * 60_000).toISOString();
  const room: OrgRoom = {
    archivedAt: null,
    createdAt: iso(60 * 24 * 3),
    description: "Every Stack teammate can read and add to this room. Ask Stack answers with company context.",
    id: "room-hq-preview",
    kind: "hq",
    name: "Ask Stack HQ",
  };
  previewRooms.set(room.id, room);
  previewMessages.set(room.id, [
    {
      content: "Welcome to the company room. Ask anything — policy, operations, product, data.",
      createdAt: iso(60 * 24 * 3),
      errorText: null,
      id: "m-1",
      model: "gpt-5.6-terra",
      role: "assistant",
      sensitiveDataDetected: false,
      status: "complete",
      updatedAt: iso(60 * 24 * 3),
    },
    {
      content: "What do we tell customers about the Lagos corridor delay?",
      createdAt: iso(60 * 24),
      errorText: null,
      id: "m-2",
      model: null,
      role: "user",
      sensitiveDataDetected: false,
      status: "complete",
      updatedAt: iso(60 * 24),
    },
    {
      content: "Per the approved wording in the Company Brain, lead with the new ETA window, apologize once, and offer the refund option for transfers over 48h. I can draft the exact message if you share the channel.",
      createdAt: iso(60 * 24 - 2),
      errorText: null,
      id: "m-3",
      model: "gpt-5.6-terra",
      role: "assistant",
      sensitiveDataDetected: false,
      status: "complete",
      updatedAt: iso(60 * 24 - 2),
    },
    {
      content: "Draft it for the Intercom snippet, keep it under 200 characters.",
      createdAt: iso(30),
      errorText: null,
      id: "m-4",
      model: null,
      role: "user",
      sensitiveDataDetected: false,
      status: "complete",
      updatedAt: iso(30),
    },
  ]);
}

async function previewEnsureHq() {
  seedPreview();
  return previewRooms.values().next().value as OrgRoom;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function ensureHqRoom(identity: DashboardIdentity): Promise<OrgRoom> {
  if (previewMode) return previewEnsureHq();
  const supabase = await createClient();
  const { data: existing } = await supabase
    .from("org_rooms")
    .select("id,organization_id,kind,name,description,created_by,archived_at,created_at")
    .eq("organization_id", identity.organizationId)
    .eq("kind", "hq")
    .is("archived_at", null)
    .limit(1)
    .maybeSingle();
  if (existing) return mapRoom(existing as RoomRow);
  const { data: created } = await supabase
    .from("org_rooms")
    .insert({
      created_by: identity.userId,
      description: "Every Stack teammate can read and add to this room. Ask Stack answers with company context.",
      kind: "hq",
      name: "Ask Stack HQ",
      organization_id: identity.organizationId,
    })
    .select("id,organization_id,kind,name,description,created_by,archived_at,created_at")
    .single();
  // A concurrent first visit can lose the unique-index race; read it back.
  if (!created) {
    const { data: reread } = await supabase
      .from("org_rooms")
      .select("id,organization_id,kind,name,description,created_by,archived_at,created_at")
      .eq("organization_id", identity.organizationId)
      .eq("kind", "hq")
      .is("archived_at", null)
      .limit(1)
      .maybeSingle();
    if (reread) return mapRoom(reread as RoomRow);
  }
  if (!created) throw new Error("The company room could not be created.");
  return mapRoom(created as RoomRow);
}

export async function listOrgRooms(identity: DashboardIdentity): Promise<OrgRoom[]> {
  if (previewMode) {
    seedPreview();
    return [...previewRooms.values()].sort((a) => (a.kind === "hq" ? -1 : 1));
  }
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("org_rooms")
    .select("id,organization_id,kind,name,description,created_by,archived_at,created_at")
    .eq("organization_id", identity.organizationId)
    .is("archived_at", null)
    .order("created_at", { ascending: true });
  if (error) throw new Error("Company rooms could not be loaded.");
  const rooms = ((data ?? []) as RoomRow[]).map(mapRoom);
  return [...rooms.filter((room) => room.kind === "hq"), ...rooms.filter((room) => room.kind !== "hq")];
}

export async function getOrgRoom(
  identity: DashboardIdentity,
  roomId: string,
): Promise<OrgRoom | null> {
  if (previewMode) {
    seedPreview();
    return previewRooms.get(roomId) ?? null;
  }
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("org_rooms")
    .select("id,organization_id,kind,name,description,created_by,archived_at,created_at")
    .eq("id", roomId)
    .eq("organization_id", identity.organizationId)
    .is("archived_at", null)
    .maybeSingle();
  if (error) throw new Error("The room could not be loaded.");
  return data ? mapRoom(data as RoomRow) : null;
}

export async function getOrgRoomMessages(
  identity: DashboardIdentity,
  roomId: string,
  limit = 200,
): Promise<OrgRoomMessage[]> {
  if (previewMode) {
    seedPreview();
    const rows = previewMessages.get(roomId) ?? [];
    return rows.slice(-limit);
  }
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("org_room_messages")
    .select("id,room_id,organization_id,author_user_id,role,content,status,error_text,model,sensitive_data_detected,created_at,updated_at")
    .eq("room_id", roomId)
    .eq("organization_id", identity.organizationId)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error("Room messages could not be loaded.");
  return ((data ?? []) as MessageRow[]).reverse().map(mapMessage);
}

export async function addUserMessage(
  identity: DashboardIdentity,
  room: OrgRoom,
  content: string,
): Promise<OrgRoomMessage> {
  const detection = redactContent(content);
  const row: OrgRoomMessage = {
    content,
    createdAt: new Date().toISOString(),
    errorText: null,
    id: randomUUID(),
    model: null,
    role: "user",
    sensitiveDataDetected: detection.replacements > 0,
    status: "complete",
    updatedAt: new Date().toISOString(),
  };
  if (previewMode) {
    previewMessages.get(room.id)?.push(row);
    return row;
  }
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("org_room_messages")
    .insert({
      author_user_id: identity.userId,
      content,
      organization_id: identity.organizationId,
      role: "user",
      room_id: room.id,
      sensitive_data_detected: row.sensitiveDataDetected,
      status: "complete",
    })
    .select("id,room_id,organization_id,author_user_id,role,content,status,error_text,model,sensitive_data_detected,created_at,updated_at")
    .single();
  if (error || !data) throw new Error("The message could not be sent.");
  return mapMessage(data as MessageRow);
}

export async function createAssistantMessage(
  identity: DashboardIdentity,
  room: OrgRoom,
  messageId: string,
  model: string | null,
): Promise<OrgRoomMessage> {
  const now = new Date().toISOString();
  const row: OrgRoomMessage = {
    content: "",
    createdAt: now,
    errorText: null,
    id: messageId,
    model,
    role: "assistant",
    sensitiveDataDetected: false,
    status: "streaming",
    updatedAt: now,
  };
  if (previewMode) {
    previewMessages.get(room.id)?.push(row);
    return row;
  }
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("org_room_messages")
    .insert({
      content: "",
      model,
      organization_id: identity.organizationId,
      role: "assistant",
      room_id: room.id,
      status: "streaming",
    })
    .select("id,room_id,organization_id,author_user_id,role,content,status,error_text,model,sensitive_data_detected,created_at,updated_at")
    .single();
  if (error || !data) throw new Error("Ask Stack could not start replying.");
  return mapMessage(data as MessageRow);
}

export async function updateAssistantMessage(
  identity: DashboardIdentity,
  roomId: string,
  messageId: string,
  patch: { content?: string; errorText?: string | null; status?: OrgRoomMessage["status"] },
): Promise<void> {
  if (previewMode) {
    const rows = previewMessages.get(roomId);
    const row = rows?.find((candidate) => candidate.id === messageId);
    if (!row) return;
    if (patch.content !== undefined) row.content = patch.content;
    if (patch.errorText !== undefined) row.errorText = patch.errorText;
    if (patch.status !== undefined) row.status = patch.status;
    row.updatedAt = new Date().toISOString();
    return;
  }
  const supabase = await createClient();
  await supabase
    .from("org_room_messages")
    .update({
      ...(patch.content !== undefined ? { content: patch.content } : {}),
      ...(patch.errorText !== undefined ? { error_text: patch.errorText } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      updated_at: new Date().toISOString(),
    })
    .eq("id", messageId)
    .eq("room_id", roomId);
}
