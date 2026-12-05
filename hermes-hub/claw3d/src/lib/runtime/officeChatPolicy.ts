import type { RuntimeCapability } from "./types";

/** File URLs are supported only when the connected adapter explicitly accepts them. */
export function officeChatPolicy(supports: (capability: RuntimeCapability) => boolean, sameOriginEmbedded: boolean) {
  return {
    attachmentsEnabled: supports("chat-attachments") && !supports("text-only-chat") && !supports("hub-agents"),
    hubChatAvailable: sameOriginEmbedded && (supports("hub-navigation") || supports("hub-agents")),
  };
}
