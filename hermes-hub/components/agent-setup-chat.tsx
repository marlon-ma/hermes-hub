"use client";

import { ArrowUpRight, Bot, LockKeyhole } from "lucide-react";
import Link from "next/link";
import { useCallback, useRef, useState } from "react";
import { AgentChatHistory } from "@/components/agent-chat-history";
import { ChatHistorySkeleton } from "@/components/chat-history-skeleton";
import { HermesComposer, type ChatMessage } from "@/components/hermes-composer";
import { Pill } from "@/components/ui";
import { useAgentChatSession } from "@/components/use-agent-chat-session";
import {
  AGENT_SETUP_PREFIX,
  agentSetupPrompt,
  agentSetupTitle,
} from "@/lib/agent-chat-surfaces";
import type { AgentTemplate } from "@/lib/agent-templates";
import type { AgentChatSession } from "@/lib/hermes/agent-chat-sessions";

type RegisteredAgent = {
  description: string;
  id: string;
  name: string;
};

const SUGGESTIONS = [
  "A daily digest of fintech posts from X and Reddit",
  "Watch our competitors' changelogs and tell me what changed",
  "Prepare my Monday review from last week's work",
  "Draft replies to support emails, but never send them",
];

/**
 * The Agent setup surface.
 *
 * There is no wizard here on purpose. Hermes owns the whole conversation: it
 * decides which tools the agent needs, writes the agent as a skill inside the
 * person's Personal runtime, schedules it, and registers it back to the Hub
 * through the `hawala-hub` MCP server. This component only opens the
 * conversation and notices when an agent shows up on the other side.
 *
 * Describing an agent takes several turns, and people leave mid-way — to look
 * something up, to answer a message — so the conversation has to survive
 * leaving the page. It does, because it is a session in the person's Personal
 * runtime: the page comes back to the one it left (see `loadAgentChatSurface`)
 * and lists the earlier ones above the transcript.
 */
export function AgentSetupChat({
  conversationId,
  history,
  initialMessages,
  recoveryPrincipal,
  template,
}: {
  conversationId: string;
  history: AgentChatSession[];
  initialMessages: ChatMessage[];
  recoveryPrincipal: string;
  template: AgentTemplate | null;
}) {
  const [agents, setAgents] = useState<RegisteredAgent[]>([]);
  // Flips once Hermes has answered at least once in this visit; combined with
  // the loaded transcript below so a resumed conversation counts too.
  const [answeredHere, setAnsweredHere] = useState(false);
  const seenRef = useRef<Set<string> | null>(null);
  const sinceRef = useRef(new Date().toISOString());
  const session = useAgentChatSession({
    initialConversationId: conversationId,
    initialHistory: history,
    initialMessages,
    newConversationTitle: agentSetupTitle(template),
    prefix: AGENT_SETUP_PREFIX,
  });
  const hadAssistantTurn = answeredHere || session.messages.some((message) => message.role === "assistant");

  // Hermes registers the agent as the last step of the conversation, so the
  // page finds out by asking after each of its turns rather than by parsing
  // the transcript for a confirmation sentence.
  const checkForNewAgents = useCallback(async () => {
    setAnsweredHere(true);
    try {
      const response = await fetch(`/api/agents/recent?since=${encodeURIComponent(sinceRef.current)}`, {
        cache: "no-store",
      });
      if (!response.ok) return;
      const body = (await response.json()) as { agents?: RegisteredAgent[] };
      const found = body.agents ?? [];
      if (found.length === 0) return;
      if (seenRef.current === null) seenRef.current = new Set();
      const seen = seenRef.current;
      const fresh = found.filter((agent) => !seen.has(agent.id));
      if (fresh.length === 0) return;
      for (const agent of fresh) seen.add(agent.id);
      setAgents((current) => [...current, ...fresh]);
    } catch {
      // A failed poll is not worth interrupting the conversation over — the
      // agent still exists and the next turn will find it.
    }
  }, []);

  return (
    <section className="agent-conversation agent-setup panel" aria-label="Build an Agent with Hermes">
      {/* A tonal band, not a bordered header: identity on the left, liveness on the right. */}
      <header className="agent-setup-head ui-band">
        <span className="agent-setup-identity">
          <span className="agent-setup-avatar"><Bot size={17} /></span>
          <span><strong>Hermes</strong><small>Agent setup</small></span>
        </span>
        {session.error ? (
          <Pill tone="attention" dot>Runtime unreachable</Pill>
        ) : (
          <Pill tone="positive" dot>Live</Pill>
        )}
      </header>

      {/* The payoff sits above the transcript: once an agent exists, the next
          step is to open it, not to scroll past the conversation that made it. */}
      {agents.length > 0 ? (
        <div className="agent-conversation-created" role="status">
          {agents.map((agent) => (
            <Link className="agent-created-card" href={`/agents/${agent.id}`} key={agent.id}>
              <span>
                <strong>{agent.name} is live</strong>
                <small>{agent.description || "Runs inside your Personal runtime"}</small>
              </span>
              <ArrowUpRight aria-hidden="true" size={15} />
            </Link>
          ))}
        </div>
      ) : null}

      <AgentChatHistory
        activeConversationId={session.conversationId}
        conversations={session.history}
        newLabel="New agent"
        onSelect={(id) => void session.openConversation(id)}
        onStartNew={session.startConversation}
      />
      {session.error ? <p className="agent-chat-history-error" role="alert">{session.error}</p> : null}

      {session.isLoading ? (
        <ChatHistorySkeleton />
      ) : session.error ? (
        <button className="soft-button" onClick={() => void session.openConversation(session.conversationId)} type="button">Try loading again</button>
      ) : (
        <HermesComposer
          conversationId={session.conversationId}
          conversationTitle={agentSetupTitle(template)}
          emptyTitle="What should this Agent take care of?"
          initialMessages={session.messages}
          initialPrompt={agentSetupPrompt(template)}
          key={session.conversationId}
          onAssistantTurnEnd={checkForNewAgents}
          onConversationActivity={session.handleConversationActivity}
          onMessagesChange={session.handleMessagesChange}
          onRunningChange={session.handleRunningChange}
          placeholder="Describe it the way you'd describe it to a colleague"
          recoveryPrincipal={recoveryPrincipal}
          resumeIncompleteTurn
          suggestions={SUGGESTIONS}
          workspaceMode="personal"
        />
      )}

      <footer className="agent-setup-foot">
        <div className="agent-setup-boundary">
          <LockKeyhole size={14} />
          <span>
            <strong>Private by default</strong>
            <small>Credentials and sessions are never shared.</small>
          </span>
        </div>
        {/* The registration poll can miss (a slow mirror, a closed tab); the
            agent list is the ground truth, so it stays one click away. */}
        {hadAssistantTurn ? (
          <Link className="soft-button" href="/agents">Go to my agents <ArrowUpRight aria-hidden="true" size={13} /></Link>
        ) : null}
      </footer>
    </section>
  );
}
