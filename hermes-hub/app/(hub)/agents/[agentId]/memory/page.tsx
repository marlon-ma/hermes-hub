import { WorkspacePageHeader } from "@/components/workspace-page";
import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { AgentPageNav } from "@/components/agent-page-nav";
import { AgentMemoryPanel, type MemoryDoc } from "@/components/agent-memory-panel";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { readProfileMemory } from "@/lib/hermes/profile-memory";
import { previewMode } from "@/lib/hermes/preview";
import { previewMyAgents } from "@/lib/hermes/preview-fixtures";
import { createClient } from "@/lib/supabase/server";

/**
 * Per-agent memory — profile agents only. Legacy agents share My Saad's
 * memory, so inspecting "their" memory here would be misleading; they get an
 * explanation and a pointer instead. Owner only: the mirror's RLS enforces it,
 * and this page never renders for shared-in viewers regardless.
 */

export default async function AgentMemoryPage({ params }: { params: Promise<{ agentId: string }> }) {
  await connection();
  const identity = await requireDashboardIdentity();
  const { agentId } = await params;

  if (previewMode) {
    const agent = previewMyAgents(true).find((entry) => entry.id === agentId);
    if (!agent) notFound();
    return (
      <div className="page workspace-page">
        <WorkspacePageHeader eyebrow={<>Memory</>} title={<>What {agent.name} has learned</>} description={<>Only you can see this. It fills in as {agent.name} works.</>} />
        <AgentPageNav agentId={agentId} active="memory" />
        <AgentMemoryPanel
          curator={{ enabled: true, interval_hours: 168, backup_keep: 5 }}
          heading={false}
          memory={{ chars: 96, content: "- Sources ranked: TechCrunch fintech tag beats the newsletter\n- Skip weekend digests — nobody reads them", limit: 2200 }}
          subjectName={agent.name}
          syncedAt={new Date().toISOString()}
          user={{ chars: 0, content: "", limit: 1500 }}
        />
      </div>
    );
  }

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
    return (
      <div className="page workspace-page">
        <WorkspacePageHeader eyebrow={<>Memory</>} title={<>{name} has no memory of its own</>} description={<>Built before agents had workspaces of their own, it shares My Saad&apos;s memory — what it learns lands there.</>} actions={<Link className="secondary-button" href="/memory">Open My Saad&apos;s memory</Link>} />
        <AgentPageNav agentId={agentId} active="memory" />
      </div>
    );
  }

  const row = await readProfileMemory(identity, profile);

  return (
    <div className="page workspace-page">
      <WorkspacePageHeader eyebrow={<>Memory</>} title={<>What {name} has learned</>} description={<>Only you can see this. It fills in as {name} works.</>} />
      <AgentPageNav agentId={agentId} active="memory" />
      <AgentMemoryPanel
        curator={row?.curator ?? null}
        heading={false}
        memory={row ? { chars: row.memoryChars, content: row.memoryContent, limit: row.memoryCharLimit } satisfies MemoryDoc : null}
        subjectName={name}
        syncedAt={row?.syncedAt ?? null}
        user={row ? { chars: row.userChars, content: row.userContent, limit: row.userCharLimit } satisfies MemoryDoc : null}
      />
    </div>
  );
}
