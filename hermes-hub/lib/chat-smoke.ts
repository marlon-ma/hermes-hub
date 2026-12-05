/**
 * Conversation ids used by the deploy smoke test (infra/hub/smoke-test.py)
 * are internal probes, not user chats. The Hub must never show them in a
 * conversation list; the sessions themselves stay in the runtime store for
 * auditability, they just are not user-visible.
 */
export function isSmokeConversationId(conversationId: string): boolean {
  return conversationId.startsWith("hub-smoke-");
}
