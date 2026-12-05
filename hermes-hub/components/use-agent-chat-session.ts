"use client";

import { useCallback, useState } from "react";
import { ChatNavigation } from "@/lib/chat-navigation";
import type { ChatMessage } from "@/components/hermes-composer";
import type { AgentChatSession } from "@/lib/hermes/agent-chat-sessions";

/**
 * Which conversation an agent surface is showing, and how to move between them.
 *
 * The New Agent page and an agent's own page are both a single HermesComposer
 * plus a list of the conversations that surface has had. Neither keeps its own
 * store: the conversations are runtime sessions sharing an id prefix, read back
 * through the same endpoint the My Saad sidebar uses.
 */
export function useAgentChatSession(input: {
  /** Set when the surface talks to an agent's own profile: conversation reads
   *  then address that profile's session store, not the workspace default. */
  agentId?: string;
  initialConversationId: string;
  initialHistory: AgentChatSession[];
  initialMessages: ChatMessage[];
  /** What a conversation this surface starts is called — the same title the
   *  composer sends with its first turn, so the entry does not rename itself on
   *  the next page load. */
  newConversationTitle: string;
  prefix: string;
}) {
  const [conversationId, setConversationId] = useState(input.initialConversationId);
  const [messages, setMessages] = useState<ChatMessage[]>(input.initialMessages);
  const [history, setHistory] = useState<AgentChatSession[]>(input.initialHistory);
  const [isLoading, setIsLoading] = useState(false);
  const [runningConversations, setRunningConversations] = useState<Set<string>>(() => new Set());
  const [navigation] = useState(() => {
    const value = new ChatNavigation<ChatMessage[]>(input.initialConversationId);
    value.record(input.initialConversationId, input.initialMessages);
    return value;
  });
  const isRunning = runningConversations.has(conversationId);
  const [error, setError] = useState<string | null>(null);

  const handleMessagesChange = useCallback((id: string, next: ChatMessage[]) => {
    navigation.record(id, next);
  }, [navigation]);

  const handleRunningChange = useCallback((running: boolean, id: string, observer: string) => {
    const active = navigation.setRunning(id, observer, running);
    setRunningConversations((current) => {
      if (current.has(id) === active) return current;
      const next = new Set(current);
      if (active) next.add(id);
      else next.delete(id);
      return next;
    });
    if (!active && navigation.currentId !== id) navigation.invalidate(id);
  }, [navigation]);

  const openConversation = useCallback(
    async (nextConversationId: string) => {
      if (nextConversationId === navigation.currentId && !error) return;
      const selection = navigation.select(nextConversationId);
      const cached = navigation.peek(nextConversationId);
      setConversationId(nextConversationId);
      setMessages(cached ?? []);
      setIsLoading(!cached);
      setError(null);
      try {
        const next = await navigation.load(nextConversationId, async () => {
          const response = await fetch(
            `/api/hermes/conversations/${encodeURIComponent(nextConversationId)}?workspace=personal`
            + (input.agentId ? `&agent=${encodeURIComponent(input.agentId)}` : ""),
            { cache: "no-store" },
          );
          const body = (await response.json().catch(() => undefined)) as
            | { error?: string; messages?: ChatMessage[] }
            | undefined;
          if (!response.ok || !body?.messages) {
            throw new Error(body?.error || "This conversation could not be loaded.");
          }
          return body.messages;
        });
        if (navigation.isCurrent(selection)) setMessages(next);
      } catch (loadError) {
        if (!navigation.isCurrent(selection) || cached) return;
        setError(loadError instanceof Error ? loadError.message : "This conversation could not be loaded.");
      } finally {
        if (navigation.isCurrent(selection)) setIsLoading(false);
      }
    },
    [error, input.agentId, navigation],
  );

  const startConversation = useCallback(() => {
    const nextId = `${input.prefix}${crypto.randomUUID()}`;
    navigation.select(nextId);
    setError(null);
    setIsLoading(false);
    setMessages([]);
    setConversationId(nextId);
  }, [input.prefix, navigation]);

  /** A conversation exists in the runtime only once it has had a turn, so a new
   *  one joins the list when it is first sent to rather than when it is minted. */
  const handleConversationActivity = useCallback(
    (activity: { conversationId: string }) => {
      setHistory((current) => {
        const existing = current.find((item) => item.conversationId === activity.conversationId);
        const entry: AgentChatSession = {
          conversationId: activity.conversationId,
          title: existing?.title ?? input.newConversationTitle,
          updatedAt: new Date().toISOString(),
        };
        return [entry, ...current.filter((item) => item.conversationId !== activity.conversationId)];
      });
    },
    [input.newConversationTitle],
  );

  return {
    conversationId,
    error,
    handleConversationActivity,
    handleRunningChange,
    handleMessagesChange,
    history,
    isLoading,
    isRunning,
    messages,
    openConversation,
    startConversation,
  };
}
