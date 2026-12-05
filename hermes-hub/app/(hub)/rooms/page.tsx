import { WorkspacePageHeader } from "@/components/workspace-page";
import Link from "next/link";
import { Users } from "lucide-react";
import { connection } from "next/server";
import { RoomChat } from "@/components/room-chat";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import {
  ensureHqRoom,
  getOrgRoom,
  getOrgRoomMessages,
  listOrgRooms,
} from "@/lib/hermes/org-rooms";

export default async function RoomsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await connection();
  const identity = await requireDashboardIdentity();
  await ensureHqRoom(identity);
  const params = await searchParams;
  const roomId = typeof params.room === "string" ? params.room : null;
  const rooms = await listOrgRooms(identity);
  // The room and its messages are both keyed by the requested id, so they
  // load together; a missing room still renders the list with no messages.
  const [selected, roomMessages] = roomId
    ? await Promise.all([getOrgRoom(identity, roomId), getOrgRoomMessages(identity, roomId)])
    : [null, []];
  const messages = selected ? roomMessages : [];

  if (selected) {
    return (
      <div className="page page-wide workspace-page">
        <RoomChat initialMessages={messages} key={selected.id} room={selected} />
      </div>
    );
  }

  return (
    <div className="page page-wide workspace-page">
      <WorkspacePageHeader eyebrow="Company workspace" title="Ask Stack rooms" description="Shared spaces where everyone talks to Ask Stack together." />

      <div className="room-list-grid">
        {rooms.map((room) => (
          <Link className="room-card workspace-panel" href={`/rooms?room=${room.id}`} key={room.id}>
            <span className="room-card-head">
              <span className="room-card-icon"><Users size={16} /></span>
              <strong>{room.name}</strong>
            </span>
            <p>{room.description}</p>
            <span className="room-card-meta">
              <Users size={11} /> Everyone at Stack
            </span>
          </Link>
        ))}
      </div>
    </div>
  );
}
