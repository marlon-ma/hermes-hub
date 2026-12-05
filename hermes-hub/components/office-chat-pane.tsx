"use client";

import Link from "next/link";
import { ArrowUpRight, Building2, LoaderCircle, MessageSquarePlus, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { AgentAvatar } from "@/components/agent-avatar";
import { AgentChatHistory } from "@/components/agent-chat-history";
import { ChatHistorySkeleton } from "@/components/chat-history-skeleton";
import { HermesComposer, type ChatMessage } from "@/components/hermes-composer";
import { Pill, type PillTone } from "@/components/ui";
import { agentChatLabel, agentChatPrefix } from "@/lib/agent-chat-surfaces";
import type { AgentChatSession } from "@/lib/hermes/agent-chat-sessions";
import { agentStatusLabels, type AgentStatus } from "@/lib/hermes/agent-presence";
import type { RuntimeWorkspaceMode } from "@/lib/hermes/runtime-queue";
import type { OfficeChatTarget } from "@/lib/office-chat-target";

const STATUS_TONES: Partial<Record<AgentStatus, PillTone>> = {
  needs_auth: "attention",
  needs_you: "attention",
  provisioning: "info",
  ready: "positive",
  waiting: "info",
  working: "positive",
};

type PaneState =
  | { phase: "loading" }
  | { phase: "error"; message: string }
  | { phase: "ready"; target: OfficeChatTarget };

/**
 * The hub's chat, docked beside the 3D office.
 *
 * The office used to carry its own text-only chat dock over the gateway
 * socket; the hub's composer (attachments, approvals, Make task, generative
 * cards, drafts, recovery) is the one people actually use, so a desk click now
 * opens the same conversation here — the agent's own page conversation when
 * the desk is a hub agent with a profile, the office's workspace session
 * otherwise (see OfficeChatTarget). One transcript, one composer.
 *
 * `onActivity` fires on every turn start/end so the frame can mirror the run
 * back onto the desk (the office animates it) and into presence (the Agents
 * tab shows it), which the office's own dock used to do for itself.
 */
export function OfficeChatPane({
  agentId,
  firstName,
  onActivity,
  onClose,
  onReply,
  onTool,
  recoveryPrincipal,
  workspaceMode,
}: {
  /** The office-side agent id (a kanban assignee / profile name). */
  agentId: string;
  firstName?: string;
  onActivity?: (agentId: string, running: boolean) => void;
  /** A reply landed on this desk's conversation — the office shows a bubble. */
  onReply?: (agentId: string, text: string) => void;
  /** The tool the desk's turn is using (null between tools). */
  onTool?: (agentId: string, tool: string | null) => void;
  onClose: () => void;
  recoveryPrincipal: string;
  workspaceMode: RuntimeWorkspaceMode;
}) {
  const [state, setState] = useState<PaneState>({ phase: "loading" });
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [history, setHistory] = useState<AgentChatSession[]>([]);
  const [switching, setSwitching] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  // Request ownership: a desk switch or a conversation switch while a fetch is
  // in flight must not let the older response land on the newer selection.
  const requestRef = useRef(0);
  const runningRef = useRef(false);

  // The frame keys this pane by desk, so a desk switch remounts it in the
  // loading state; a retry resets to loading in its click handler. The effect
  // itself only ever sets state from the response.
  useEffect(() => {
    const request = ++requestRef.current;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(
          `/api/office/chat?workspace=${workspaceMode}&agent=${encodeURIComponent(agentId)}`,
          { cache: "no-store", signal: controller.signal },
        );
        const data = (await response.json().catch(() => null)) as
          | (OfficeChatTarget & { error?: undefined })
          | { error?: string }
          | null;
        if (request !== requestRef.current) return;
        if (!response.ok || !data || "error" in data && data.error) {
          setState({ phase: "error", message: (data && "error" in data && data.error) || "This desk's conversation could not be opened." });
          return;
        }
        const target = data as OfficeChatTarget;
        setState({ phase: "ready", target });
        setConversationId(target.conversationId);
        setMessages(target.messages);
        setHistory(target.kind === "agent" ? target.history : []);
      } catch (error) {
        if (controller.signal.aborted || request !== requestRef.current) return;
        setState({ phase: "error", message: error instanceof Error ? error.message : "This desk's conversation could not be opened." });
      }
    })();
    return () => controller.abort();
  }, [agentId, reloadNonce, workspaceMode]);

  // A desk switch while a turn is running ends the office-side "working" mark
  // for the old desk; the run itself continues in the runtime.
  useEffect(() => {
    return () => {
      if (runningRef.current) {
        runningRef.current = false;
        onActivity?.(agentId, false);
      }
    };
    // onActivity identity is stable from the frame; agentId is the key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId]);

  const handleRunningChange = useCallback((running: boolean) => {
    if (runningRef.current === running) return;
    runningRef.current = running;
    onActivity?.(agentId, running);
  }, [agentId, onActivity]);
  const handleTool = useCallback((tool: string | null) => {
    onTool?.(agentId, tool);
  }, [agentId, onTool]);
  const handleReply = useCallback((text: string) => {
    onReply?.(agentId, text);
  }, [agentId, onReply]);

  const target = state.phase === "ready" ? state.target : null;
  const chatWorkspace: RuntimeWorkspaceMode = target?.workspaceMode ?? workspaceMode;
  const directAgentId = target?.kind === "agent" ? target.agentId : undefined;

  const openConversation = useCallback(async (id: string) => {
    if (!target || target.kind !== "agent" || id === conversationId) return;
    const request = ++requestRef.current;
    setSwitching(true);
    try {
      const response = await fetch(
        `/api/hermes/conversations/${encodeURIComponent(id)}?workspace=personal&agent=${encodeURIComponent(target.agentId)}`,
        { cache: "no-store" },
      );
      const data = (await response.json().catch(() => null)) as { messages?: ChatMessage[]; error?: string } | null;
      if (request !== requestRef.current) return;
      if (!response.ok || !data?.messages) {
        setState({ phase: "error", message: data?.error ?? "This conversation could not be loaded." });
        return;
      }
      setMessages(data.messages);
      setConversationId(id);
    } catch {
      if (request === requestRef.current) setState({ phase: "error", message: "This conversation could not be loaded." });
    } finally {
      if (request === requestRef.current) setSwitching(false);
    }
  }, [conversationId, target]);

  const startConversation = useCallback(() => {
    if (!target || target.kind !== "agent") return;
    requestRef.current += 1;
    setSwitching(false);
    setMessages([]);
    setConversationId(`${agentChatPrefix(target.agentId)}${crypto.randomUUID()}`);
  }, [target]);

  const handleConversationActivity = useCallback((input: { conversationId: string; title: string }) => {
    setHistory((current) => {
      const now = new Date().toISOString();
      const existing = current.find((entry) => entry.conversationId === input.conversationId);
      const next: AgentChatSession = existing
        ? { ...existing, title: input.title || existing.title, updatedAt: now }
        : { conversationId: input.conversationId, title: input.title, updatedAt: now };
      return [next, ...current.filter((entry) => entry.conversationId !== input.conversationId)].slice(0, 8);
    });
  }, []);

  const retry = useCallback(() => {
    setState({ phase: "loading" });
    setConversationId(null);
    setReloadNonce((value) => value + 1);
  }, []);

  const name = target?.name ?? agentId;
  const statusTone = target?.status ? STATUS_TONES[target.status] ?? "neutral" : "neutral";

  return (
    <aside aria-label={`Chat with ${name}`} className="office-chat-pane" data-testid="office-chat-pane">
      <header className="office-chat-pane-head">
        <AgentAvatar name={name} size={32} />
        <div className="office-chat-pane-identity">
          <strong>{name}</strong>
          <span>
            {target?.kind === "agent"
              ? "Direct conversation"
              : target?.viaWorkspace
                ? `${workspaceMode === "company" ? "Stack" : "Saad"} answers for this agent`
                : workspaceMode === "company" ? "Company workspace" : "Only you"}
          </span>
        </div>
        {target?.status ? (
          <Pill tone={statusTone} dot className="office-chat-pane-status" data-status={target.status}>
            {agentStatusLabels[target.status]}
          </Pill>
        ) : null}
        <div className="office-chat-pane-actions">
          {target?.kind === "agent" ? (
            <button
              aria-label="New conversation"
              className="icon-button"
              disabled={switching}
              onClick={startConversation}
              title="New conversation"
              type="button"
            >
              <MessageSquarePlus size={16} />
            </button>
          ) : null}
          {target ? (
            <Link
              aria-label={target.kind === "agent" ? `Open ${name}'s page` : "Open in full chat"}
              className="icon-button"
              href={target.href}
              title={target.kind === "agent" ? "Open the agent's page" : "Open in full chat"}
            >
              <ArrowUpRight size={16} />
            </Link>
          ) : null}
          <button aria-label="Close chat" className="icon-button" onClick={onClose} title="Close chat" type="button">
            <X size={16} />
          </button>
        </div>
      </header>

      {target?.kind === "agent" && history.length > 0 && conversationId ? (
        <AgentChatHistory
          activeConversationId={conversationId}
          conversations={history}
          newLabel="New"
          onSelect={(id) => void openConversation(id)}
          onStartNew={startConversation}
        />
      ) : null}

      <div className="office-chat-pane-body">
        {state.phase === "loading" || switching || !conversationId ? (
          state.phase === "error" ? (
            <OfficeChatPaneError message={state.message} onRetry={retry} />
          ) : (
            <ChatHistorySkeleton placeholder={`Message ${name}`} />
          )
        ) : state.phase === "error" ? (
          <OfficeChatPaneError message={state.message} onRetry={retry} />
        ) : (
          <HermesComposer
            agentId={directAgentId}
            autoFocusInput
            conversationId={conversationId}
            conversationTitle={target?.kind === "agent" ? agentChatLabel(name) : `Office · ${name}`}
            emptyTitle={`What do you need from ${name}?`}
            firstName={firstName}
            initialMessages={messages}
            key={conversationId}
            onActiveToolChange={handleTool}
            onConversationActivity={handleConversationActivity}
            onReplyPreview={handleReply}
            onRunningChange={handleRunningChange}
            placeholder={`Message ${name}`}
            recoveryPrincipal={recoveryPrincipal}
            resumeIncompleteTurn
            suggestions={
              target?.kind === "agent"
                ? ["What are you working on right now?", "Run your job now and show me the result", "What did you do most recently?"]
                : ["What is everyone working on?", "Give me a status update", "Make a task for this"]
            }
            workspaceMode={chatWorkspace}
          />
        )}
      </div>
    </aside>
  );
}

function OfficeChatPaneError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="office-chat-pane-error" role="alert">
      <Building2 aria-hidden="true" size={18} />
      <p>{message}</p>
      <button className="soft-button" onClick={onRetry} type="button">
        <LoaderCircle size={13} /> Try again
      </button>
    </div>
  );
}
