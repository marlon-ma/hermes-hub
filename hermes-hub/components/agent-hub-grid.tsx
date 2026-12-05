import Link from "next/link";
import { ArrowUpRight, Bot, BrainCircuit, Building2, CircleAlert, Globe2, Library, LockKeyhole, Share2, Users } from "lucide-react";
import { AgentAvatar } from "@/components/agent-avatar";
import { PageRefreshButton } from "@/components/page-refresh-button";
import { Note, Pill, type PillTone } from "@/components/ui";
import { RelativeTime } from "@/lib/format-time";
import { agentScope, type AgentScope, type HubAgent } from "@/lib/hermes/agent-hub";
import { agentStatusLabels, presenceSubtitle, type AgentStatus } from "@/lib/hermes/agent-presence";
import type { AgentActivity, AgentAttentionChip } from "@/lib/hermes/agent-attention-core";
import { officeAgentIdForDisplayName } from "@/lib/office-agent-id";
import { officeChatHref } from "@/lib/office-chat-target";

const scopeLabels: Record<AgentScope, string> = {
  company: "Stack",
  private: "Private",
  shared_in: "Shared with you",
  shared_out: "Shared",
};

/** Status → pill tone. Silence (neutral) is health for paused / offline / draft. */
const statusTones: Record<AgentStatus, PillTone> = {
  active: "positive",
  draft: "neutral",
  needs_auth: "attention",
  needs_you: "attention",
  offline: "neutral",
  paused: "neutral",
  provisioning: "info",
  ready: "positive",
  retired: "neutral",
  waiting: "info",
  working: "positive",
};

function AgentIcon({ kind }: { kind: HubAgent["kind"] }) {
  if (kind === "company_brain") return <BrainCircuit size={17} />;
  if (kind === "company_service") return <Building2 size={17} />;
  if (kind === "company_template") return <Library size={17} />;
  return <Bot size={17} />;
}

function ScopeIcon({ scope }: { scope: AgentScope }) {
  if (scope === "private") return <LockKeyhole size={11} />;
  if (scope === "company") return <Building2 size={11} />;
  return <Users size={11} />;
}

/** Where this agent's desk is: the office of the workspace whose runtime it
 *  runs on. Company services and Stack live in the company office; your own
 *  agents in the personal one. Null when the office cannot address the agent
 *  by name (see lib/office-agent-id.ts) or it is not a desk at all. */
function agentOfficeHref(agent: HubAgent, scope: AgentScope): string | null {
  if (agent.id === "company-brain" || agent.id === "my-saad") return null;
  if (agent.kind === "company_template") return null;
  const officeId = officeAgentIdForDisplayName(agent.name);
  if (!officeId) return null;
  return officeChatHref(officeId, scope === "company" ? "company" : "personal");
}

function agentHref(agent: HubAgent) {
  // The company brain is the org chat itself, not an agent definition — a
  // definition row never exists for it, so its detail page would 404.
  if (agent.id === "company-brain") return "/home";
  return agent.id === "my-saad" ? "/my-saad" : `/agents/${agent.id}`;
}

/** One muted line: what the agent finished last, and how much is still open. */
function ActivityLine({ activity }: { activity: AgentActivity }) {
  const open = `${activity.openCount} open`;
  if (!activity.lastCompletedAt) {
    return (
      <p className="agent-card-activity">
        {activity.openCount === 0 ? "No tasks yet" : `Nothing finished yet · ${open}`}
      </p>
    );
  }
  return (
    <p className="agent-card-activity">
      Finished{" "}
      {activity.lastCompletedTitle ? <>&lsquo;<span className="agent-card-activity-title">{activity.lastCompletedTitle}</span>&rsquo;</> : "a task"}
      {" · "}
      <RelativeTime iso={activity.lastCompletedAt} />
      {" · "}
      {open}
    </p>
  );
}

export function AgentHubGrid({
  activity = {},
  agents,
  attention = {},
}: {
  /** agent id → last completion + open count; absent means no board yet. */
  activity?: Record<string, AgentActivity | undefined>;
  agents: HubAgent[];
  /** agent id → needs-attention chip; absent means healthy (silence is health). */
  attention?: Record<string, AgentAttentionChip | undefined>;
}) {
  if (!agents.length) return null;

  return (
    <div className="agent-hub-grid">
      {agents.map((agent) => {
        const scope = agentScope(agent);
        // Only your own agents can be shared, and My Saad itself never is.
        const canShare = scope === "private" || scope === "shared_out";
        const chip = attention[agent.id];
        const subtitle = presenceSubtitle(agent.status, agent.statusDetail);
        const recent = activity[agent.id];
        const officeHref = agentOfficeHref(agent, scope);
        return (
          <article className="agent-card" data-scope={scope} key={agent.id}>
            <header className="agent-card-identity">
              {agent.kind === "personal_agent"
                ? <AgentAvatar name={agent.name} size={32} />
                : <span className="agent-card-icon"><AgentIcon kind={agent.kind} /></span>}
              <div className="agent-card-identity-copy">
                {/* The title link covers the surface; Share remains above it. */}
                <h3 className="agent-card-name"><Link href={agentHref(agent)}>{agent.name}</Link></h3>
                <div className="agent-card-meta">
                  <span className="agent-card-scope"><ScopeIcon scope={scope} />{scopeLabels[scope]}</span>
                  {agent.browserEnabled ? <span aria-label="Browser policy configured" className="agent-card-browser" role="img" title="Browser policy configured"><Globe2 aria-hidden="true" size={12} /></span> : null}
                </div>
              </div>
            </header>
            <div className="agent-card-purpose">
              <p className="agent-card-description">{agent.description}</p>
              {recent ? <ActivityLine activity={recent} /> : null}
            </div>
            <div className="agent-card-state">
              <span className="agent-card-signals">
                {chip ? <Pill tone={chip.kind === "schedule" ? "info" : "attention"} className="agent-card-attention" data-attention={chip.kind} title={`${agent.name} needs attention`}><CircleAlert aria-hidden="true" />{chip.label}</Pill> : null}
                <Pill tone={statusTones[agent.status] ?? "neutral"} dot className="agent-card-status" data-status={agent.status}>{agentStatusLabels[agent.status]}</Pill>
              </span>
              {subtitle ? <p className="agent-card-presence">{subtitle}</p> : null}
            </div>
            <footer className="agent-card-actions">
              {officeHref ? <Link aria-label={`Chat with ${agent.name} at their desk in the office`} title="Chat at their desk in the office" className="agent-card-office" href={officeHref}><Building2 size={15} /></Link> : null}
              {canShare && agent.id !== "my-saad" ? <Link aria-label={`Share ${agent.name}`} title={`Share ${agent.name}`} className="agent-card-share" href={`/agents/${agent.id}/share`}><Share2 size={16} /></Link> : <ArrowUpRight aria-hidden="true" className="agent-card-open" size={17} />}
            </footer>
          </article>
        );
      })}
    </div>
  );
}

export function AgentHubError({ message }: { message?: string }) {
  return (
    <Note tone="attention" className="agent-hub-alert" role="alert" icon={<CircleAlert aria-hidden="true" />}>
      <strong>Agents are temporarily unavailable.</strong> Try loading the directory again.
      <PageRefreshButton />
      {message ? (
        <details>
          <summary>Details</summary>
          <span>{message}</span>
        </details>
      ) : null}
    </Note>
  );
}
