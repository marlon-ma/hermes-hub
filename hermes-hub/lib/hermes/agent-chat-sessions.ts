import "server-only";
import { randomUUID } from "node:crypto";
import { agentChatTitle } from "@/lib/agent-chat-surfaces";
import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import {
  getRuntimeConversationMessages,
  listRuntimeConversations,
} from "@/lib/hermes/runtime-client";
import type {
  ConversationSource,
  RuntimeConversationMessage,
} from "@/lib/hermes/runtime-queue";
import {
  resolveAuthorizedAgentTarget,
  resolveAuthorizedRuntimeTarget,
} from "@/lib/hermes/runtime-target";

export type AgentChatSession = {
  conversationId: string;
  /** Filled by the server loader; the client activity handler may leave it
   *  unset (the chat surface supplies a default). */
  messageCount?: number;
  source?: ConversationSource;
  title: string;
  updatedAt: string;
};

export type AgentChatSurface = {
  conversationId: string;
  history: AgentChatSession[];
  messages: RuntimeConversationMessage[];
};

/** How long a half-finished conversation stays the one you land back on.
 *  Longer than "I switched tabs to check something" and shorter than "I came
 *  back the next morning to build a different agent". */
const RESUME_WINDOW_MS = 24 * 60 * 60 * 1000;
const HISTORY_LIMIT = 8;

/**
 * The state an agent chat surface opens in.
 *
 * Both agent surfaces — New Agent and one agent's page — used to mint a fresh
 * conversation id on every render, so navigating away and back lost the
 * transcript and re-sent the opening instruction as a brand new conversation.
 * The conversations themselves were never lost: they live in the person's
 * Personal runtime, the same store the My Saad sidebar reads. This finds them
 * again — the recent ones for the surface's history list, and the transcript of
 * whichever one the visit should continue.
 *
 * Conversation ids for a surface share a prefix (`agent-setup-`,
 * `agent-<id>-`), which is what makes them findable without a second store.
 */
export async function loadAgentChatSurface(input: {
  /** Set to list conversations from this agent's own profile store instead of
   *  the workspace default — the direct-chat surface. */
  agentId?: string;
  /** How a conversation reads in the list when its runtime title is the opening
   *  instruction rather than something a person wrote. */
  fallbackTitle: string;
  identity: DashboardIdentity;
  prefix: string;
  /** The title this visit would give a new conversation. Only a conversation
   *  that carries it gets resumed, which is what keeps "build a Researcher"
   *  from landing in the half-finished Analyst you were describing an hour ago
   *  while still coming back to the Researcher you left. */
  resumeTitle: string;
  seedPrompt: string;
}): Promise<AgentChatSurface> {
  const fresh: AgentChatSurface = {
    conversationId: `${input.prefix}${randomUUID()}`,
    history: [],
    messages: [],
  };

  try {
    const target = input.agentId
      ? (await resolveAuthorizedAgentTarget(input.identity, input.agentId)).target
      : await resolveAuthorizedRuntimeTarget(input.identity, "personal");
    const conversations = await listRuntimeConversations({
      identity: input.identity,
      target,
      workspaceMode: "personal",
    });
    // listRuntimeConversations returns newest first.
    const history = conversations
      .filter((conversation) => conversation.conversationId.startsWith(input.prefix))
      .slice(0, HISTORY_LIMIT)
      .map((conversation) => ({
        conversationId: conversation.conversationId,
        messageCount: conversation.messageCount,
        source: conversation.source,
        title: agentChatTitle(conversation.title, input.seedPrompt, input.fallbackTitle),
        updatedAt: conversation.updatedAt,
      }));

    const resumable = history.find(
      (conversation) =>
        conversation.title === input.resumeTitle
        && Date.now() - new Date(conversation.updatedAt).getTime() < RESUME_WINDOW_MS,
    );
    if (!resumable) return { ...fresh, history };

    const messages = await getRuntimeConversationMessages({
      conversationId: resumable.conversationId,
      identity: input.identity,
      target,
      workspaceMode: "personal",
    });
    // An id with no transcript behind it is a session that never got a turn in.
    // Opening it would suppress the opening instruction and leave a blank page,
    // so treat it as if it were not there.
    if (messages.length === 0) return { ...fresh, history };
    return { conversationId: resumable.conversationId, history, messages };
  } catch {
    // The runtime bridge is loopback-only and absent in preview. Opening a new
    // conversation is the honest degradation: the composer surfaces the real
    // error when the person sends something.
    return fresh;
  }
}
