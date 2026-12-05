import { WorkspacePageHeader } from "@/components/workspace-page";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { AgentPageNav } from "@/components/agent-page-nav";
import { AgentTabFeedback } from "@/components/agent-tab-feedback";
import { hasSupabaseConfig } from "@/lib/supabase/config";
import { ScheduledResults } from "@/components/scheduled-results";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { loadScheduledOutput } from "@/lib/hermes/cron-outbox";
import { previewMode } from "@/lib/hermes/preview";
import { previewMyAgents } from "@/lib/hermes/preview-fixtures";
import { createClient } from "@/lib/supabase/server";
import { loadAgentExecutionHistory } from "@/lib/hermes/execution-history";
import { AgentExecutionHistory } from "@/components/agent-execution-history";

/** Owner-only saved Cron artifacts with explicit native provenance. */
export default async function AgentResultsPage({ params }: { params: Promise<{ agentId: string }> }) {
  await connection();
  const identity = await requireDashboardIdentity();
  const { agentId } = await params;

  if (previewMode) {
    const agent = previewMyAgents(true).find((entry) => entry.id === agentId);
    if (!agent) notFound();
    const now = new Date();
    return (
      <div className="page workspace-page">
        <WorkspacePageHeader eyebrow={<>Results</>} title={<>Saved results for {agent.name}</>} description={<>Saved output grouped by native routine, newest first within each source. Only you can see these.</>} />
        <AgentPageNav agentId={agentId} active="results" />
        <ScheduledResults
          agentId={agentId}
          agentName={agent.name}
          output={{
            runtimeId: "preview",
            profile: "default",
            skill: "researcher",
            jobId: "3f884974d129",
            jobName: "Fintech pulse · weekday mornings",
            runs: [
              { id: "preview-1", at: new Date(now.getTime() - 86_400_000).toISOString(), kind: "response", executionId: null, truncated: false, body: "## Fintech pulse\n\n- Stripe shipped usage-based billing for platforms\n- Two more banks joined the instant-payments pilot\n" },
              { id: "preview-2", at: new Date(now.getTime() - 172_800_000).toISOString(), kind: "response", executionId: null, truncated: false, body: "## Fintech pulse\n\n- Quiet day. One funding round worth noting.\n" },
            ],
          }}
        />
      </div>
    );
  }

  if (!hasSupabaseConfig) return <AgentTabFeedback title="Results unavailable" message="Connect your workspace to view this agent’s results." retry={false} />;
  const supabase = await createClient();
  const { data: installation, error } = await supabase
    .from("agent_installations")
    .select("id,display_name")
    .eq("agent_definition_id", agentId)
    .eq("organization_id", identity.organizationId)
    .eq("owner_user_id", identity.userId)
    .eq("status", "active")
    .maybeSingle();
  if (error) return <AgentTabFeedback title="Results unavailable" message="Your agent could not be loaded. Try again." />;
  if (!installation) notFound();

  const name = installation.display_name;
  const historyPromise = loadAgentExecutionHistory(identity, installation.id).catch(() => null);
  const loaded = await loadScheduledOutput(identity, installation.id)
    .then((output) => ({ ok: true as const, output }))
    .catch(() => ({ ok: false as const, reason: "Saved results could not be read — try again." }));
  const history = await historyPromise;

  return (
    <div className="page workspace-page">
      <WorkspacePageHeader eyebrow={<>Results</>} title={<>Saved results for {name}</>} description={<>Saved output grouped by native routine, newest first within each source. Only you can see these.</>} />
      <AgentPageNav agentId={agentId} active="results" />
      <AgentExecutionHistory history={history} />
      <ScheduledResults
        key={agentId}
        agentId={agentId}
        agentName={name}
        failure={loaded.ok ? null : loaded.reason}
        output={loaded.ok ? loaded.output : null}
      />
    </div>
  );
}
