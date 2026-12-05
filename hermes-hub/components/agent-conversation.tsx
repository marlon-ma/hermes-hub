"use client";

import { LockKeyhole } from "lucide-react";
import { WorkspacePageHeader } from "@/components/workspace-page";
import styles from "./workspace-experience.module.css";
import { useRouter } from "next/navigation";
import { useCallback } from "react";
import { AgentChatHistory } from "@/components/agent-chat-history";
import { ChatHistorySkeleton } from "@/components/chat-history-skeleton";
import { HermesComposer, type ChatMessage } from "@/components/hermes-composer";
import { useAgentChatSession } from "@/components/use-agent-chat-session";
import { agentChatLabel, agentChatPrefix } from "@/lib/agent-chat-surfaces";
import type { AgentChatSession } from "@/lib/hermes/agent-chat-sessions";

/**
 * Talking to one agent — through Saad, or directly.
 *
 * Two modes, chosen by `directProfile`:
 *
 * - **Via Saad** (default): an agent is a skill inside your Personal runtime,
 *   and this is the same personal chat as /home. The server adds this agent's
 *   context when the person sends a message. Saad uses `list_agents` /
 *   `skill_view` / `update_agent` to work on it. Right for legacy skill-only
 *   agents and for *changing* an agent.
 * - **Direct** (`directProfile` set): registrar-built agents live in their own
 *   Hermes profile, and the turn streams into that profile's sessions, memory,
 *   and SOUL — you talk *to* the agent, not about it. No opening instruction
 *   is needed; the profile is the scope.
 */
export function AgentConversation({
  agentId,
  agentName,
  conversationId,
  directProfile = null,
  history,
  initialMessages,
  recoveryPrincipal,
}: {
  agentId: string;
  agentName: string;
  conversationId: string;
  /** The agent's own profile name when the Hub can talk to it directly. */
  directProfile?: string | null;
  history: AgentChatSession[];
  initialMessages: ChatMessage[];
  recoveryPrincipal: string;
}) {
  const router = useRouter();
  const direct = Boolean(directProfile);
  const session = useAgentChatSession({
    agentId: direct ? agentId : undefined,
    initialConversationId: conversationId,
    initialHistory: history,
    initialMessages,
    newConversationTitle: agentChatLabel(agentName),
    prefix: agentChatPrefix(agentId),
  });

  // A change to an agent republishes a version, so the spec cards above this
  // conversation go stale the moment Hermes finishes editing it.
  const refreshDefinition = useCallback(() => router.refresh(), [router]);

  return (
    <section className="agent-conversation panel workspace-panel" aria-label={`Work with ${agentName}`}>
      <WorkspacePageHeader compact className={styles.conversationHeader} eyebrow={direct ? "Agent workspace · Direct conversation" : "My Saad · Private conversation"} title={agentName} />

      <AgentChatHistory
        activeConversationId={session.conversationId}
        conversations={session.history}
        newLabel="New conversation"
        onSelect={(id) => void session.openConversation(id)}
        onStartNew={session.startConversation}
      />
      {session.error ? <p className="agent-chat-history-error" role="alert">{session.error}</p> : null}

      {session.isLoading ? (
        <ChatHistorySkeleton placeholder={direct ? `Message ${agentName}` : `Ask ${agentName} for something`} />
      ) : session.error ? (
        <button className="soft-button" onClick={() => void session.openConversation(session.conversationId)} type="button">Try loading again</button>
      ) : (
        <HermesComposer
          agentId={direct ? agentId : undefined}
          conversationId={session.conversationId}
          conversationTitle={agentChatLabel(agentName)}
          emptyTitle={`What do you need from ${agentName}?`}
          initialMessages={session.messages}
          key={session.conversationId}
          onAssistantTurnEnd={refreshDefinition}
          onConversationActivity={session.handleConversationActivity}
          onMessagesChange={session.handleMessagesChange}
          onRunningChange={session.handleRunningChange}
          placeholder={
            direct ? `Message ${agentName}` : `Ask ${agentName} for something, or change how it works`
          }
          recoveryPrincipal={recoveryPrincipal}
          resumeIncompleteTurn
          suggestions={
            direct
              ? [
                `Run your job now and show me the result`,
                `What did you do most recently?`,
                `What are you working on right now?`,
              ]
              : [
                `Run ${agentName} now and show me the result`,
                `What did ${agentName} do most recently?`,
                `Change what ${agentName} covers`,
                `Change when ${agentName} runs`,
              ]
          }
          workspaceMode="personal"
        />
      )}

      <div className="agent-conversation-actions">
        <div>
          <LockKeyhole size={14} />
          <span>
            <strong>Runs in your Personal runtime</strong>
            <small>This conversation is never shared with the agent&apos;s viewers.</small>
          </span>
        </div>
      </div>
    </section>
  );
}
