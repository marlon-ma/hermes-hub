import { WorkspacePageHeader } from "@/components/workspace-page";
import Link from "next/link";
import { ArrowLeft, Activity, LockKeyhole, ScrollText, Settings2, UserRound } from "lucide-react";
import { AgentAvatar } from "@/components/agent-avatar";
import { AgentDescriptionEditor } from "@/components/agent-description-editor";
import { SharedAgentTasks, type SharedAgentTask } from "@/components/shared-agent-tasks";
import { Note, Panel, Pill, StatTiles, type PillTone } from "@/components/ui";

const SCOPE_LABELS: Record<"tasks" | "chat" | "both", string> = {
  tasks: "Tasks",
  chat: "Chat",
  both: "Tasks + Chat",
};

/**
 * What a grantee sees when an agent has been shared with them.
 *
 * Read-only by design, not by omission: a runner session would execute inside
 * the owner's container with the owner's credentials, which the sharing
 * boundary forbids. Until workspace sessions land, this page shows what the
 * share actually grants — attribution, the published definition, presence,
 * and (with activity visibility) aggregate task stats. Never task titles,
 * never memory, never the owner's conversation.
 */

export type SharedAgentStats = {
  totalRecent: number;
  doneRecent: number;
  runningNow: number;
  blockedNow: number;
};

const PRESENCE_LABELS: Record<string, string> = {
  needs_you: "Needs its owner",
  offline: "Offline",
  paused: "Paused",
  ready: "Ready",
  waiting: "Waiting",
  working: "Working",
};

const PRESENCE_TONES: Record<string, PillTone> = {
  needs_you: "attention",
  offline: "neutral",
  paused: "neutral",
  ready: "positive",
  waiting: "info",
  working: "positive",
};

function expiryLabel(expiresAt: string | null): string | null {
  if (!expiresAt) return null;
  const remaining = Date.parse(expiresAt) - Date.now();
  if (Number.isNaN(remaining)) return null;
  if (remaining <= 0) return "Access expired";
  const days = Math.ceil(remaining / 86_400_000);
  return days === 1 ? "Access expires today" : `Access expires in ${days}d`;
}

export function SharedAgentView({
  agentId,
  canManage,
  canEditDescription = false,
  description,
  displayName,
  expiresAt,
  instructions,
  officeVisibility,
  ownerLabel,
  presence,
  role,
  scope,
  stats,
  tasks,
}: {
  agentId: string;
  /** Manager grants can reach the sharing page (that is what the role is for). */
  canManage: boolean;
  canEditDescription?: boolean;
  description: string;
  displayName: string;
  expiresAt: string | null;
  /** Latest PUBLISHED version's instructions — never drafts. Null when none. */
  instructions: string | null;
  officeVisibility: string;
  /** "Marlon's Saad" via the display-name lookup, or null when unresolvable. */
  ownerLabel: string | null;
  presence: { status: string; summary: string } | null;
  role: string;
  /** Tasks the grantee may read (tasks/both scope). Null when not included. */
  tasks: SharedAgentTask[] | null;
  scope: "tasks" | "chat" | "both" | null;
  stats: SharedAgentStats | null;
}) {
  const expiry = expiryLabel(expiresAt);
  return (
    <div className="page workspace-page agent-detail-page">
      <WorkspacePageHeader eyebrow="Shared with you" title={displayName} description={<>{canEditDescription ? <AgentDescriptionEditor agentId={agentId} description={description} /> : description}<p className="small faint">Shared by {ownerLabel ?? "a teammate"} · your access: {role}{expiry ? ` · ${expiry}` : ""}</p></>} actions={<><Link className="soft-button" href="/agents"><ArrowLeft size={14} /> Agents</Link>{canManage ? <Link className="soft-button" href={`/agents/${agentId}/share`}><Settings2 size={15} /> Manage sharing</Link> : null}</>} />

      <section className="agent-shared-grid">
        <Panel as="article" pad="md" className="agent-shared-panel">
          <div className="agent-shared-panel-head">
            <AgentAvatar name={displayName} size={44} />
            <div>
              <span className="ui-eyebrow">Status</span>
              <h2>{presence ? PRESENCE_LABELS[presence.status] ?? presence.status : "No status yet"}</h2>
            </div>
            {presence ? <Pill tone={PRESENCE_TONES[presence.status] ?? "neutral"} dot>{PRESENCE_LABELS[presence.status] ?? presence.status}</Pill> : null}
          </div>
          <p>{presence?.summary || `${ownerLabel ?? "The owner"} hasn't published a status for this agent yet.`}</p>
        </Panel>

        <Panel as="article" pad="md" className="agent-shared-panel">
          <div className="agent-shared-panel-head">
            <span className="agent-shared-icon"><ScrollText size={20} /></span>
            <div><span className="ui-eyebrow">Published definition</span><h2>{instructions ? "What it does" : "Not published yet"}</h2></div>
          </div>
          <p>{instructions ?? "The owner hasn't published a reviewed version of this agent yet."}</p>
        </Panel>

        {stats ? (
          <Panel as="article" pad="md" className="agent-shared-panel agent-shared-panel-wide">
            <div className="agent-shared-panel-head">
              <span className="agent-shared-icon"><Activity size={20} /></span>
              <div><span className="ui-eyebrow">Activity</span><h2>Last 7 days</h2></div>
            </div>
            <StatTiles items={[
              { label: "Tasks this week", value: stats.totalRecent },
              { label: "Done", value: stats.doneRecent, tone: stats.doneRecent ? "positive" : "well" },
              { label: "Running now", value: stats.runningNow, tone: stats.runningNow ? "accent" : "well" },
              { label: "Blocked", value: stats.blockedNow, tone: stats.blockedNow ? "attention" : "well" },
            ]} />
            <p className="small faint">Counts only — task contents stay with the owner.</p>
          </Panel>
        ) : null}

        {tasks ? (
          <SharedAgentTasks tasks={tasks} />
        ) : null}

        <Panel as="article" pad="md" className="agent-shared-panel">
          <div className="agent-shared-panel-head">
            <span className="agent-shared-icon"><UserRound size={20} /></span>
            <div><span className="ui-eyebrow">Your access</span><h2>{role}</h2></div>
          </div>
          <div className="ui-inline" data-gap="sm">
            <Pill tone="accent">{role}</Pill>
            {scope ? <Pill>{SCOPE_LABELS[scope]}</Pill> : null}
            <Pill>{officeVisibility}</Pill>
          </div>
          <p>
            Running shared agents lands with workspace sessions. Until then this
            page is read-only — ask {ownerLabel ?? "the owner"} if you need a run.
          </p>
        </Panel>
      </section>

      <Note tone="positive" className="agent-shared-boundary" icon={<LockKeyhole aria-hidden="true" />}>
        <strong>Runs behind the owner&apos;s Personal boundary</strong>
        <span>Sharing grants the workspace and published results — never the owner&apos;s files, memory, or credentials.</span>
      </Note>
    </div>
  );
}
