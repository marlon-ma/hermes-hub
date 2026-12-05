/**
 * Cross-tab coherence for the chat surface, over a BroadcastChannel.
 *
 * Pilot users keep the Hub open in several tabs at once; without this the
 * sidebar forks per tab and two tabs can stream into the same conversation.
 * This is UX coherence, not correctness — runtime session concurrency is
 * ultimately serialized by the runtime itself (X-Hermes-Session-Key) — so
 * every path here is best-effort and degrades silently where the channel is
 * unavailable (older Safari, some private modes).
 */

export type ChatBroadcastEvent =
  | {
      type: "activity";
      conversationId: string;
      title: string;
      updatedAt: string;
      workspaceMode: "company" | "personal";
    }
  | { type: "deleted"; conversationId: string }
  | { type: "seen"; conversationId: string; at: string }
  /** "I am about to stream into this conversation — anyone already doing so?" */
  | { type: "claim"; conversationId: string; claimId: string }
  /** Reply to a claim from the tab that holds a live stream for it. */
  | { type: "busy"; conversationId: string; claimId: string };

const CHANNEL_NAME = "hermes-chat";

export type ChatChannel = {
  close: () => void;
  post: (event: ChatBroadcastEvent) => void;
  subscribe: (listener: (event: ChatBroadcastEvent) => void) => () => void;
};

/** Returns null where BroadcastChannel is unsupported — callers degrade to
 *  poll/storage-event behavior, which already exists. */
export function openChatChannel(): ChatChannel | null {
  if (typeof BroadcastChannel === "undefined") return null;
  const channel = new BroadcastChannel(CHANNEL_NAME);
  const listeners = new Set<(event: ChatBroadcastEvent) => void>();
  channel.onmessage = (message: MessageEvent) => {
    const event = message.data as ChatBroadcastEvent | undefined;
    if (!event || typeof event !== "object" || typeof event.type !== "string") return;
    for (const listener of listeners) listener(event);
  };
  return {
    close: () => channel.close(),
    post: (event) => {
      try {
        channel.postMessage(event);
      } catch {
        // A closing tab can race its own postMessage; nothing to recover.
      }
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/**
 * Best-effort double-streaming guard: post a claim for the conversation and
 * wait `timeoutMs` for any tab with a live stream to answer `busy`. Resolves
 * true when another tab objected. Not a lock — two simultaneous claims can
 * both pass; the runtime's session key serializes the turns regardless.
 */
export function claimConversation(
  channel: ChatChannel,
  conversationId: string,
  timeoutMs = 150,
): Promise<boolean> {
  const claimId = crypto.randomUUID();
  return new Promise((resolve) => {
    const unsubscribe = channel.subscribe((event) => {
      if (event.type === "busy" && event.claimId === claimId) {
        unsubscribe();
        clearTimeout(timer);
        resolve(true);
      }
    });
    const timer = setTimeout(() => {
      unsubscribe();
      resolve(false);
    }, timeoutMs);
    channel.post({ claimId, conversationId, type: "claim" });
  });
}
