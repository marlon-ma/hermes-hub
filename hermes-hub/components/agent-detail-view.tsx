import Link from "next/link";
import { Brain, Building2, CircleSlash, Pause } from "lucide-react";
import { ChatHub } from "@/components/chat-hub";
import { AgentPageNav } from "@/components/agent-page-nav";
import { AgentBrowserButton } from "@/components/agent-browser-button";
import { AgentLifecycleControls } from "@/components/agent-lifecycle-controls";
import { AgentDescriptionEditor } from "@/components/agent-description-editor";
import { Note, Pill, type PillTone } from "@/components/ui";
import {
  agentChatLabel,
  agentChatPrefix,
} from "@/lib/agent-chat-surfaces";
import type { AgentChatSurface } from "@/lib/hermes/agent-chat-sessions";
import type { BrowserControlData } from "@/lib/hermes/browser-control";
import type { ChatModelOption } from "@/lib/hermes/chat-model-options";
import type { RuntimeConversationSummary } from "@/lib/hermes/runtime-queue";
import { officeAgentIdForDisplayName } from "@/lib/office-agent-id";
import { officeChatHref } from "@/lib/office-chat-target";

/** Installation status → what the identity strip calls it. */
const LIFECYCLE_LABELS: Record<string, string> = {
  active: "Active",
  archived: "Retired",
  paused: "Paused",
};

const LIFECYCLE_TONES: Record<string, PillTone> = {
  active: "positive",
  archived: "neutral",
  paused: "attention",
};

function lifecycleLabel(status: string): string {
  return LIFECYCLE_LABELS[status] ?? status.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

/**
 * The agent page — the same chat surface as My Saad, scoped to this agent.
 *
 * The layout is ChatHub's: conversation history in the left rail, the
 * transcript and composer on the right. The only differences are the surface
 * label (the agent's name), the conversations listed (this agent's prefix),
 * and — for direct-workspace agents — the runtime target the chat routes to.
 *
 * Above the chat sits the tab strip, then a one-line identity strip — status,
 * description, and the lifecycle controls that act on that status — so a
 * person landing here knows what this agent is before they type. Share lives
 * in the tab strip; it is not repeated here.
 */
export function AgentDetailView({
  agentId,
  browserData,
  canEditDescription = false,
  conversation,
  description = null,
  directProfile = null,
  displayName,
  firstName,
  installationStatus = null,
  initialDraft,
  browserTaskId,
  modelOptions,
  officeWorkspace = "company",
  recoveryPrincipal,
  suggestions,
}: {
  agentId: string;
  /** This agent's scoped browser workspace (identities, sessions, policies).
   *  Absent when the agent has no installation or in legacy previews. */
  browserData?: BrowserControlData;
  canEditDescription?: boolean;
  conversation: AgentChatSurface;
  /** The definition's description — what this agent is for, in one line. */
  description?: string | null;
  /** The agent's own runtime workspace when the Hub can chat with it directly. */
  directProfile?: string | null;
  displayName: string;
  firstName?: string;
  /** Installation status, so the page can offer pause / resume / retire. */
  installationStatus?: string | null;
  initialDraft?: string;
  browserTaskId?: string;
  modelOptions: ChatModelOption[];
  /** Which office holds this agent's desk: the workspace whose runtime the
   *  installation runs on. */
  officeWorkspace?: "company" | "personal";
  recoveryPrincipal: string;
  suggestions: string[];
}) {
  const direct = Boolean(directProfile);
  const conversations: RuntimeConversationSummary[] = conversation.history.map((session) => ({
    conversationId: session.conversationId,
    messageCount: session.messageCount ?? 0,
    source: session.source ?? "dashboard",
    title: session.title,
    updatedAt: session.updatedAt,
    workspaceMode: "personal",
  }));
  const paused = installationStatus === "paused";
  const archived = installationStatus === "archived";
  const officeAgentId = officeAgentIdForDisplayName(displayName);

  return (
    <div className="chat-hub-page agent-chat-page">
      <AgentPageNav agentId={agentId} active="chat" />
      <section className="agent-identity-strip" aria-label={`About ${displayName}`}>
        {installationStatus ? (
          <Pill tone={LIFECYCLE_TONES[installationStatus] ?? "neutral"} dot className="agent-identity-status" data-lifecycle={installationStatus}>
            {lifecycleLabel(installationStatus)}
          </Pill>
        ) : null}
        {canEditDescription ? (
          <AgentDescriptionEditor agentId={agentId} description={description ?? ""} />
        ) : description?.trim() ? <p>{description.trim()}</p> : <p className="agent-identity-blank">No description yet.</p>}
        {officeAgentId || installationStatus ? (
          <div className="agent-identity-actions">
            {officeAgentId ? (
              <>
                <Link
                  className="soft-button"
                  href={officeChatHref(officeAgentId, officeWorkspace)}
                  title="Open the office with this conversation beside the agent's desk"
                >
                  <Building2 size={13} /> Chat at desk
                </Link>
                <Link className="soft-button" href={`/office?focus=${encodeURIComponent(officeAgentId)}&edit=brain${officeWorkspace === "personal" ? "&workspace=personal" : ""}`}>
                  <Brain size={13} /> Open brain editor
                </Link>
              </>
            ) : null}
            {installationStatus ? <AgentLifecycleControls agentId={agentId} agentName={displayName} status={installationStatus} /> : null}
          </div>
        ) : null}
      </section>
      {paused ? (
        <Note tone="attention" className="agent-lifecycle-banner" role="status" icon={<Pause aria-hidden="true" />}>
          This agent is paused — it won&apos;t pick up tasks until you resume it.
        </Note>
      ) : null}
      {archived ? (
        <Note className="agent-lifecycle-banner" role="status" icon={<CircleSlash aria-hidden="true" />}>
          This agent is retired. Its memory and task history are kept, but it no longer runs.
        </Note>
      ) : null}
      <ChatHub
        key={browserTaskId ?? "agent-chat"}
        backHref="/agents"
        agentId={direct ? agentId : undefined}
        browserAgentId={browserData?.scopeAgentId}
        conversationIdPrefix={agentChatPrefix(agentId)}
        conversationTitle={agentChatLabel(displayName)}
        deliveredProjects={[]}
        firstName={firstName}
        initialConversationId={browserTaskId ? `${agentChatPrefix(agentId)}${browserTaskId}` : conversation.conversationId}
        initialConversations={conversations}
        initialDraft={initialDraft}
        initialSelectedConversationId={browserTaskId ? `${agentChatPrefix(agentId)}${browserTaskId}` : conversation.conversationId}
        headerActions={browserData ? <AgentBrowserButton initialData={browserData} /> : undefined}
        modelOptions={modelOptions}
        recoveryPrincipal={recoveryPrincipal}
        refreshOnAssistantTurnEnd
        suggestions={suggestions}
        surfaceLabel={displayName}
        workspaceMode="personal"
      />
    </div>
  );
}
