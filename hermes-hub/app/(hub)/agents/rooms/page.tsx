import { WorkspacePageHeader } from "@/components/workspace-page";
import { connection } from "next/server";
import { AgentRooms } from "@/components/agent-rooms";
import { PageRefreshButton } from "@/components/page-refresh-button";
import {
  listRoomMemberOptions,
  listRooms,
  resolveRoomRuntime,
  RoomError,
  type RoomMemberOption,
  type RoomSummary,
} from "@/lib/hermes/agent-rooms";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { previewMode } from "@/lib/hermes/preview";

/**
 * Group rooms: two to six of your agents discussing one thing on your runtime,
 * driven by the gateway (upstream hosted rooms). You watch the log, say
 * something to steer, and can stop or close it. Cross-runtime rooms are a
 * later step; today a room's members all live on the same runtime.
 */
export default async function AgentRoomsPage() {
  await connection();
  let rooms: RoomSummary[] = [];
  let members: RoomMemberOption[] = [];
  let unavailable: string | null = null;

  if (previewMode) {
    members = [
      { agentId: "00000000-0000-4000-8000-0000000000b1", displayName: "Librarian", profile: "librarian", slug: "librarian" },
      { agentId: "00000000-0000-4000-8000-0000000000b2", displayName: "Analyst", profile: "analyst", slug: "analyst" },
    ];
  } else {
    try {
      const identity = await requireDashboardIdentity();
      const runtime = await resolveRoomRuntime(identity, "personal");
      [rooms, members] = await Promise.all([
        listRooms(runtime.target),
        listRoomMemberOptions(identity, runtime.runtimeId),
      ]);
    } catch (error) {
      unavailable = error instanceof RoomError
        ? error.message
        : "Rooms need a runtime on the multi-agent build. Your runtime will pick it up on its next update.";
    }
  }

  return (
    <div className="page workspace-page">
      <WorkspacePageHeader eyebrow={<>Agents</>} title={<>Rooms</>} description={<>Put two to six of your agents in a room to work through one question together.</>} />
      {unavailable ? (
        <section className="panel panel-pad agent-rooms-unavailable" role="status">
          <h2>Rooms are not available yet</h2>
          <p>{unavailable}</p>
          <PageRefreshButton />
        </section>
      ) : (
        <AgentRooms initialMembers={members} initialRooms={rooms} workspace="personal" />
      )}
    </div>
  );
}
