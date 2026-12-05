import { WorkspacePageHeader } from "@/components/workspace-page";
import Link from "next/link";
import { ArrowUpRight, Headphones, Plus, Users } from "lucide-react";
import { connection } from "next/server";
import { AgentHubError, AgentHubGrid } from "@/components/agent-hub-grid";
import { AgentDirectoryBrowser } from "@/components/agent-directory-browser";
import styles from "@/components/agents-directory.module.css";
import { SaadMascot } from "@/components/saad-mascot";
import { EmptyState, Note, Panel, SectionHeader, Stack } from "@/components/ui";
import { getAgentAttention } from "@/lib/hermes/agent-attention";
import { agentScope, getAgentDirectory, type AgentScope } from "@/lib/hermes/agent-hub";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { listCompanyProjects } from "@/lib/hermes/shared-projects";
import { SharedProjectGrid } from "@/components/shared-project-grid";

// Office used to be a second page. The split was by query, not by user intent —
// people look for "an agent", then narrow. These are the ways they narrow.
const FILTERS = [
  { label: "All", scopes: null, value: "all" },
  { label: "Stack", scopes: ["company"], value: "company" },
  { label: "Yours", scopes: ["private", "shared_out"], value: "yours" },
  { label: "Shared with you", scopes: ["shared_in"], value: "shared" },
  // Retired agents leave every other view; this is the shelf where they can
  // be restored or deleted for good.
  { label: "Retired", scopes: null, value: "retired" },
] as const satisfies readonly { label: string; scopes: readonly AgentScope[] | null; value: string }[];

const EMPTY_COPY: Record<string, { canCreate: boolean; description: string; title: string }> = {
  all: { canCreate: true, description: "Describe a job and Hermes builds the agent.", title: "No agents yet" },
  company: { canCreate: false, description: "Company services appear here once published.", title: "No Stack agents" },
  shared: { canCreate: false, description: "Agents teammates share with you land here.", title: "Nothing shared with you" },
  yours: { canCreate: true, description: "Describe a job and Hermes builds the agent.", title: "You have no agents yet" },
  retired: { canCreate: false, description: "Retire an agent from its page and it lands here, ready to restore or delete.", title: "No retired agents" },
};

/** The Create agent CTA, or its disabled twin when creation cannot succeed yet. */
function CreateAgentAction({ disabledReason }: { disabledReason: string | null }) {
  if (disabledReason) {
    return (
      <button className="primary-button" disabled title={disabledReason} type="button">
        <Plus size={16} /> Create agent
      </button>
    );
  }
  return (
    <Link className="primary-button" href="/agents/new"><Plus size={16} /> Create agent</Link>
  );
}

export default async function AgentsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await connection();
  const [identity, params] = await Promise.all([requireDashboardIdentity(), searchParams]);
  const [directory, companyProjects, attention] = await Promise.all([
    getAgentDirectory(identity, { includeRetired: true }),
    listCompanyProjects(identity),
    getAgentAttention(identity),
  ]);
  // A runtime that is still starting used to bounce this page to /my-saad. The
  // person then had no idea why; now the page says so and stays put.
  const runtimeStarting = directory.available && !directory.personalRuntimeReady;
  const createDisabledReason = !directory.available
    ? "Agents are temporarily unavailable."
    : runtimeStarting
      ? "Your Saad runtime is still starting. Agents can be created once it is ready."
      : null;

  const requested = typeof params.scope === "string" ? params.scope : "all";
  const active = FILTERS.find((entry) => entry.value === requested) ?? FILTERS[0];
  // Retired agents live only on their own shelf; every other filter (All
  // included) shows the working fleet.
  const retiredAgents = directory.agents.filter((agent) => agent.status === "retired");
  const liveAgents = directory.agents.filter((agent) => agent.status !== "retired");
  const select = (entry: (typeof FILTERS)[number]) =>
    entry.value === "retired"
      ? retiredAgents
      : entry.scopes
        ? liveAgents.filter((agent) => (entry.scopes as readonly AgentScope[]).includes(agentScope(agent)))
        : liveAgents;
  const counts = new Map<string, number>(FILTERS.map((entry) => [entry.value, select(entry).length]));
  const visible = select(active);
  const empty = EMPTY_COPY[active.value] ?? EMPTY_COPY.all;

  return (
    <div className={`page page-wide workspace-page ${styles.workspace}`}>
      <WorkspacePageHeader eyebrow="Your workspace" title="Agents" description="Find the right agent. Pick up where it left off." actions={<><Link className="soft-button" href="/agents/rooms"><Users size={15} /> Rooms</Link><CreateAgentAction disabledReason={createDisabledReason} /></>} />

      {!directory.available ? <AgentHubError message={directory.message} /> : null}
      {runtimeStarting ? (
        <Note className="agent-hub-notice" role="status" icon={<SaadMascot state="resting" size="mini" />}>
          <span>
            <strong>Your Saad runtime is still starting</strong> — agents appear once it is ready.
          </span>
          <Link className="secondary-button" href="/my-saad">Check My Saad</Link>
        </Note>
      ) : null}

      <nav className={`workspace-tabs ${styles.scopes}`} aria-label="Filter agents">
        {FILTERS.map((entry) => (
          <Link
            aria-current={entry.value === active.value ? "page" : undefined}
            href={entry.value === "all" ? "/agents" : `/agents?scope=${entry.value}`}
            key={entry.value}
          >
            {entry.label}
            <em>{directory.available ? counts.get(entry.value) ?? 0 : "—"}</em>
          </Link>
        ))}
      </nav>

      {directory.available ? (
        <AgentDirectoryBrowser key={`${identity.organizationId}:${identity.userId}`} entries={visible.map((agent) => ({
          id: agent.id,
          name: agent.name,
          description: agent.description,
          owner: agent.ownerLabel,
          status: agent.status,
          attention: Boolean(attention.byAgent[agent.id]) || agent.status === "needs_auth" || agent.status === "needs_you",
          card: <AgentHubGrid activity={attention.activity} agents={[agent]} attention={attention.byAgent} />,
        }))} emptyState={(
          <EmptyState
            className={styles.empty}
            tone="raised"
            icon={<SaadMascot state="resting" size="mini" />}
            titleAs="h2"
            title={empty.title}
            description={empty.description}
            actions={(
              <>
                {active.value !== "all" ? <Link className="secondary-button" href="/agents">View all agents</Link> : null}
                {empty.canCreate ? <CreateAgentAction disabledReason={createDisabledReason} /> : null}
              </>
            )}
          />
        )} />
      ) : null}

      {/* The live Intercom console is a real running service, not a card. It kept
          its own section on Office, so it keeps one under the Stack filter. */}
      {active.value === "company" ? (
        <Stack gap="lg" className="agent-hub-company">
          {/* Conversations opened to the whole company. Not agents, so not in
              the grid above — and listed rather than pushed, or fifty people
              sharing four each buries everyone. See docs/shared-projects.md. */}
          <div>
            <SectionHeader eyebrow="Shared with everyone" title="Projects" hint="Conversations teammates opened to all of Stack." size="lg" />
            <SharedProjectGrid projects={companyProjects} />
          </div>

          {identity.role === "admin" || identity.role === "security_admin" ? (
            <Panel as={Link} href="/support" interactive pad="md" className="agent-hub-link-card">
              <span className="agent-hub-link-icon"><Headphones aria-hidden="true" size={20} /></span>
              <span className="agent-hub-link-copy"><strong>Customer Support</strong><span>Review Intercom cases, investigate issues, and prepare replies.</span></span>
              <ArrowUpRight aria-hidden="true" size={18} />
            </Panel>
          ) : null}
        </Stack>
      ) : null}

    </div>
  );
}
