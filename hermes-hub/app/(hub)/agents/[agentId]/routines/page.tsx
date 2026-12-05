import { notFound } from "next/navigation";
import { connection } from "next/server";
import { AgentPageNav } from "@/components/agent-page-nav";
import { AgentRoutines } from "@/components/agent-routines";
import { AgentTabFeedback } from "@/components/agent-tab-feedback";
import { WorkspacePageHeader } from "@/components/workspace-page";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";
import { previewMode } from "@/lib/hermes/preview";
import { previewMyAgents } from "@/lib/hermes/preview-fixtures";

export default async function AgentRoutinesPage({ params }: { params: Promise<{ agentId: string }> }) {
  await connection();
  const { agentId } = await params;
  const identity = await requireDashboardIdentity();
  const chrome = (name: string, installationId: string) => <div className="page workspace-page">
    <WorkspacePageHeader eyebrow="Routines" title={`Routines for ${name}`} description="Native schedules for this Agent, with timing, saved output, and controls." />
    <AgentPageNav agentId={agentId} active="routines" />
    <AgentRoutines installationId={installationId} />
  </div>;
  if (previewMode) {
    const agent = previewMyAgents(true).find((entry) => entry.id === agentId);
    if (!agent) notFound();
    return chrome(agent.name, agentId);
  }
  const supabase = await createClient();
  const { data, error } = await supabase.from("agent_installations").select("id,display_name")
    .eq("agent_definition_id", agentId).eq("organization_id", identity.organizationId)
    .eq("owner_user_id", identity.userId).eq("status", "active").maybeSingle();
  if (error) return <AgentTabFeedback title="Routines unavailable" message="Your Agent could not be loaded. Try again." />;
  if (!data) notFound();
  return chrome(data.display_name, data.id);
}
