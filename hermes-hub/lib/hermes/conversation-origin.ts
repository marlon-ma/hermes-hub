// Origin classification for hub conversation ids. Origin is encoded in the
// conversation-id prefix (see lib/agent-chat-surfaces.ts: "agent-setup-" for
// the builder, "agent-<agentId>-" for one agent's page; the office adapter
// writes "office-<agentId>" — docs/plans/2026-08-25-office-hub-unification.md,
// Phase 2). Slack is detected by its session prefix in runtime-client.ts, not
// here. Any FUTURE origin (cron/kanban/delegate) must mint its own id prefix
// here to be badgeable — otherwise it silently reads as an ordinary dashboard
// chat.
//
// Deliberately NOT "server-only": this module holds string parsing, not
// secrets, and node --test cannot resolve the server-only guard (same reason
// edge-guards.ts exists apart from the rate-limit barrel).
import type { ConversationSource } from "@/lib/hermes/runtime-queue";

export type ConversationOrigin = {
  source: ConversationSource;
  /** Set when source is "agent" or "office": which agent the conversation belongs to. */
  sourceAgentId?: string;
};

const AGENT_CONVERSATION = /^agent-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-/;
// The whole conversation segment: "office-<agentId>", e.g. "office-hermes".
// Office agent ids are roster slugs (hyphens allowed), so capture to the end.
const OFFICE_CONVERSATION = /^office-([a-zA-Z0-9_-]+)$/;

export function isOfficeConversation(conversationId: string): boolean {
  return OFFICE_CONVERSATION.test(conversationId);
}

export function describeConversationId(conversationId: string): ConversationOrigin {
  if (conversationId.startsWith("agent-setup-")) return { source: "agent-setup" };
  const agentMatch = AGENT_CONVERSATION.exec(conversationId);
  if (agentMatch) return { source: "agent", sourceAgentId: agentMatch[1] };
  const officeMatch = OFFICE_CONVERSATION.exec(conversationId);
  if (officeMatch) return { source: "office", sourceAgentId: officeMatch[1] };
  return { source: "dashboard" };
}
