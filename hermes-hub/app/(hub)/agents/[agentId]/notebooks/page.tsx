import { WorkspacePageHeader } from "@/components/workspace-page";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { AgentPageNav } from "@/components/agent-page-nav";
import { AgentTabFeedback } from "@/components/agent-tab-feedback";
import { hasSupabaseConfig } from "@/lib/supabase/config";
import { ProfileNotebooks } from "@/components/profile-notebooks";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { readProfileNotebooks } from "@/lib/hermes/profile-notebooks";
import { newestNotebook, type ProfileNotebook } from "@/lib/hermes/profile-notebooks-payload";
import { previewMode } from "@/lib/hermes/preview";
import { previewMyAgents } from "@/lib/hermes/preview-fixtures";
import { createClient } from "@/lib/supabase/server";

/**
 * What an agent has written down and keeps adding to.
 *
 * This is the home a knowledge-keeping agent never had: memory is capped and
 * curated, task results are per-run slices, and neither accumulates into
 * something you can read as a document. Notebooks do.
 */
export default async function AgentNotebooksPage({ params }: { params: Promise<{ agentId: string }> }) {
  await connection();
  const identity = await requireDashboardIdentity();
  const { agentId } = await params;

  if (previewMode) {
    const agent = previewMyAgents(true).find((entry) => entry.id === agentId);
    if (!agent) notFound();
    // Fixed timestamps: the render must stay pure, and a preview fixture has
    // no reason to move.
    const sample = [
      {
        name: "reading-library.md",
        bytes: 4096,
        updatedAt: "2026-08-11T09:15:00Z",
        content: "# Reading library\n\n## Payments\n- **Instant payments are becoming table stakes** — three banks joined the pilot this month. [source](https://example.com/a)\n- **Stripe's usage-based billing** changes how platforms price. [source](https://example.com/b)\n\n## Added this week\n- 4 articles, 1 talk\n",
      },
      { name: "open-questions.md", bytes: 900, updatedAt: "2026-08-10T17:40:00Z", content: "" },
    ];
    return (
      <div className="page workspace-page">
        <WorkspacePageHeader eyebrow={<>Notebooks</>} title={<>What {agent.name} keeps</>} description={<>Documents this agent writes and updates as it works. Only you can see them.</>} />
        <AgentPageNav agentId={agentId} active="notebooks" />
        <ProfileNotebooks
          agentId={agentId}
          agentName={agent.name}
          initialContent={sample[0].content}
          initialName={sample[0].name}
          notebooks={sample}
        />
      </div>
    );
  }

  if (!hasSupabaseConfig) return <AgentTabFeedback title="Notebooks unavailable" message="Connect your workspace to view this agent’s notebooks." retry={false} />;
  const supabase = await createClient();
  const { data: installation, error } = await supabase
    .from("agent_installations")
    .select("display_name,profile")
    .eq("agent_definition_id", agentId)
    .eq("organization_id", identity.organizationId)
    .eq("owner_user_id", identity.userId)
    .maybeSingle();
  if (error) return <AgentTabFeedback title="Notebooks unavailable" message="Your agent could not be loaded. Try again." />;
  if (!installation) notFound();

  const name = installation.display_name;
  const profile = typeof installation.profile === "string"
    && installation.profile.trim()
    && installation.profile.trim() !== "default"
    ? installation.profile.trim()
    : null;

  // Open the most recently updated notebook so the tab is useful on arrival.
  // The provider only embeds a body for a notebook named in the request and
  // has no "newest" selector, so the list read comes first and the body read
  // second; a runtime that did not answer renders as a failure, not as empty.
  let notebooks: ProfileNotebook[] = [];
  let failure: string | null = null;
  let initialContent = "";
  let initialName: string | null = null;
  let initialOpenError: string | null = null;
  if (profile) {
    const listed = await readProfileNotebooks(identity, profile);
    if (!listed.ok) {
      failure = listed.reason;
    } else {
      notebooks = listed.notebooks;
      const newest = newestNotebook(notebooks);
      if (newest) {
        initialName = newest.name;
        const opened = await readProfileNotebooks(identity, profile, newest.name);
        // The list came through; a body that did not is the reader's problem
        // to retry, not a reason to hide the shelf.
        const matched = opened.ok ? opened.notebooks.find((entry) => entry.name === newest.name) : null;
        initialContent = matched?.content ?? "";
        initialOpenError = !opened.ok ? opened.reason : !matched ? "This notebook is no longer available. Refresh the page to update the list." : null;
      }
    }
  }

  return (
    <div className="page workspace-page">
      <WorkspacePageHeader eyebrow={<>Notebooks</>} title={<>What {name} keeps</>} description={<>Documents this agent writes and updates as it works. Only you can see them.</>} />
      <AgentPageNav agentId={agentId} active="notebooks" />
      <ProfileNotebooks
        agentId={agentId}
        agentName={name}
        key={`${agentId}:${initialName}:${newestNotebook(notebooks)?.updatedAt}:${failure}:${initialOpenError}`}
        failure={failure}
        initialOpenError={initialOpenError}
        initialContent={initialContent}
        initialName={initialName}
        notebooks={notebooks}
      />
    </div>
  );
}
