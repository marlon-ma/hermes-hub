import { notFound } from "next/navigation";
import { connection } from "next/server";
import { AgentPeerMessages } from "@/components/agent-peer-messages";
import { AgentTabFeedback } from "@/components/agent-tab-feedback";
import { hasSupabaseConfig } from "@/lib/supabase/config";
import { getAgentPeerMessages } from "@/lib/hermes/agent-messages";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { previewMode } from "@/lib/hermes/preview";
import { previewMyAgents } from "@/lib/hermes/preview-fixtures";
import { createClient } from "@/lib/supabase/server";

/**
 * What this agent has said to other agents and what they said back. These are
 * the Bot Chat exchanges the Hub relayed between runtimes (send_agent_message);
 * they never appear in the agent's own conversation list because upstream keeps
 * the canonical Bot Chat session hidden.
 */
export default async function AgentMessagesPage({
  params,
}: {
  params: Promise<{ agentId: string }>;
}) {
  await connection();
  const { agentId } = await params;

  if (previewMode) {
    const agent = previewMyAgents(true).find((entry) => entry.id === agentId);
    if (!agent) notFound();
    return (
      <AgentPeerMessages agentId={agentId} name={agent.name} messages={[{
        id: "preview-1",
        direction: "sent",
        counterpartSlug: "librarian",
        counterpartName: "Librarian",
        counterpartAgentId: null,
        body: "Which of last quarter's board decks mention the pricing change?",
        reply: "Two: the March deck (slide 14) and the June update (slide 3).",
        status: "succeeded",
        errorMessage: null,
        createdAt: "2026-09-04T09:00:00.000Z",
        completedAt: "2026-09-04T09:01:40.000Z",
      }]} />
    );
  }

  if (!hasSupabaseConfig) return <AgentTabFeedback title="Messages unavailable" message="Connect your workspace to view agent messages." retry={false} />;
  const identity = await requireDashboardIdentity();
  const supabase = await createClient();
  const { data: installation, error } = await supabase
    .from("agent_installations")
    .select("id,display_name")
    .eq("agent_definition_id", agentId)
    .eq("organization_id", identity.organizationId)
    .eq("owner_user_id", identity.userId)
    .maybeSingle();
  if (error) return <AgentTabFeedback title="Messages unavailable" message="Your agent could not be loaded. Try again." />;
  if (!installation) notFound();

  const loaded = await getAgentPeerMessages(identity, installation.id as string).then((messages) => ({ messages, failure: null })).catch(() => ({ messages: [], failure: "Your messages could not be loaded. Try again." }));
  return <AgentPeerMessages key={agentId} agentId={agentId} name={installation.display_name as string} {...loaded} />;
}
