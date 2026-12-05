import { PRESENTATIONS, type ChatUiPresentation } from "./chat-ui-parts.ts";

export function initialChatUiPresentation(): ChatUiPresentation {
  return "inline";
}

export function resolveChatUiPresentation(
  current: ChatUiPresentation,
  requested: ChatUiPresentation,
  userInitiated: boolean,
): ChatUiPresentation {
  if (!PRESENTATIONS.has(requested)) return current;
  if ((requested === "fullscreen" || requested === "pip") && !userInitiated) return current;
  return requested;
}
