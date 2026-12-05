import { WorkspacePageHeader } from "@/components/workspace-page";
import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { AgentPageNav } from "@/components/agent-page-nav";
import { TaskCenter } from "@/components/task-center";
import { EmptyState } from "@/components/ui";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import {
  getPersonalRuntimeWriteHealth,
  getTaskRuntimes,
  type KanbanBoard,
  type TaskRuntime,
} from "@/lib/hermes/kanban";
import { getWorkerBoard } from "@/lib/hermes/worker-bridge";
import { previewMode } from "@/lib/hermes/preview";
import { previewAgentTasks, previewMyAgents } from "@/lib/hermes/preview-fixtures";
import { createClient } from "@/lib/supabase/server";

/**
 * Everything one agent has been asked to do, in one place: the same kanban
 * board as the Tasks page, scoped to this agent's profile. Done cards carry
 * the result and attachments, so a completed digest/report lives right next
 * to the chat that asked for it.
 */
export default async function AgentTasksPage({
  params,
}: {
  params: Promise<{ agentId: string }>;
}) {
  await connection();
  const { agentId } = await params;

  // Everything the preview and the live page share: the header, the tab
  // strip, and the board. Only the data differs. The Chat tab is the way back
  // to the agent, so there is no separate back link.
  const chrome = (name: string, body: React.ReactNode) => (
    <div className="page workspace-page">
      <WorkspacePageHeader eyebrow="Tasks" title={`What ${name} is working on`} description="Open work and finished cards, with their results and files. Only you can see this." />
      <AgentPageNav agentId={agentId} active="tasks" />
      {body}
    </div>
  );
  const board = (
    props: { initialBoard: KanbanBoard; initialRuntimes: TaskRuntime[]; kanbanHealth: string | null; profile: string },
  ) => (
    <TaskCenter
      embedded
      heading={false}
      initialBoard={props.initialBoard}
      initialRuntimes={props.initialRuntimes}
      kanbanHealth={props.kanbanHealth}
      lockedAssignee={props.profile}
    />
  );

  if (previewMode) {
    const agent = previewMyAgents(true).find((entry) => entry.id === agentId);
    if (!agent) notFound();
    const runtimeId = "00000000-0000-4000-8000-0000000000a1";
    return chrome(agent.name, board({
      initialBoard: {
        available: true,
        syncedAt: new Date().toISOString(),
        tasks: previewAgentTasks(agentId),
      },
      initialRuntimes: [{
        runtimeId,
        displayName: "My Saad",
        workspaceMode: "personal",
        isDefault: true,
      }],
      kanbanHealth: null,
      profile: agentId,
    }));
  }

  const identity = await requireDashboardIdentity();
  const supabase = await createClient();
  const { data: installation } = await supabase
    .from("agent_installations")
    .select("display_name,profile")
    .eq("agent_definition_id", agentId)
    .eq("organization_id", identity.organizationId)
    .eq("owner_user_id", identity.userId)
    .maybeSingle();
  if (!installation) notFound();

  const profile =
    typeof installation.profile === "string"
    && installation.profile.trim()
    && installation.profile.trim() !== "default"
      ? installation.profile.trim()
      : null;
  const name = installation.display_name;

  if (!profile) {
    return chrome(name, (
      <EmptyState tone="raised" titleAs="h2" title={`${name} has no tasks of its own`} description="This agent runs as part of My Saad. Its work appears on the Tasks page under My Saad." actions={<Link className="secondary-button" href="/tasks">Open Tasks</Link>} />
    ));
  }

  // Same live source as /tasks and the client poll (the worker bridge), so
  // the first paint and the first refresh show the same cards. The bridge's
  // /v1/board takes no assignee filter, so the scope is applied here.
  const [liveBoard, runtimes, kanbanHealth] = await Promise.all([
    getWorkerBoard(identity)
      .then((live) => ({
        ...live,
        tasks: live.tasks.filter((task) => task.assignee === profile && task.status !== "archived"),
      }))
      .catch((): KanbanBoard => ({
        available: false,
        message: "The runtime worker did not answer. It may be restarting.",
        syncedAt: null,
        tasks: [],
      })),
    getTaskRuntimes(identity),
    getPersonalRuntimeWriteHealth(identity),
  ]);

  return chrome(name, board({
    initialBoard: liveBoard,
    initialRuntimes: runtimes,
    kanbanHealth,
    profile,
  }));
}
