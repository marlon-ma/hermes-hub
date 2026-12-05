export type SupportDraftStreamState = {
  content: string;
  intercomConversationVerified: boolean;
  replyCompleted: boolean;
  conversationId?: string;
};

type SupportDraftEventPayload = {
  content?: unknown;
  delta?: unknown;
  tool?: unknown;
  tool_name?: unknown;
  args?: unknown;
};

const REQUIRED_INTERCOM_TOOL = "intercom_get_conversation";
const TOOL_NAMESPACE_SEPARATORS = ["__", ".", "/", ":"];

export function initialSupportDraftStreamState(conversationId?: string): SupportDraftStreamState {
  return { content: "", intercomConversationVerified: false, replyCompleted: false, conversationId };
}

function isRequiredIntercomTool(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const name = value.trim().toLowerCase();
  return name === REQUIRED_INTERCOM_TOOL
    || TOOL_NAMESPACE_SEPARATORS.some((separator) => name.endsWith(`${separator}${REQUIRED_INTERCOM_TOOL}`));
}

/** Accumulates only evidence and reply content relevant to the Support surface.
 * Returning the same object for unrelated frames lets the caller avoid a
 * React update for heartbeats and other runtime lifecycle events. */
export function reduceSupportDraftStream(
  state: SupportDraftStreamState,
  eventName: string,
  payload: SupportDraftEventPayload,
): SupportDraftStreamState {
  let content = state.content;
  let intercomConversationVerified = state.intercomConversationVerified;
  let replyCompleted = state.replyCompleted;

  if (eventName === "assistant.delta" && typeof payload.delta === "string" && payload.delta) {
    content += payload.delta;
  } else if (eventName === "assistant.completed" && typeof payload.content === "string") {
    content = payload.content;
    replyCompleted = true;
  }

  if (
    eventName === "tool.completed"
    && isRequiredIntercomTool(payload.tool_name ?? payload.tool)
    && (!state.conversationId || (
      payload.args !== null && typeof payload.args === "object"
      && "conversation_id" in payload.args
      && String(payload.args.conversation_id) === state.conversationId
    ))
  ) {
    intercomConversationVerified = true;
  }

  if (
    content === state.content
    && intercomConversationVerified === state.intercomConversationVerified
    && replyCompleted === state.replyCompleted
  ) {
    return state;
  }
  return { ...state, content, intercomConversationVerified, replyCompleted };
}

export function completeSupportDraft(state: SupportDraftStreamState): string {
  if (!state.intercomConversationVerified) {
    throw new Error(
      "Company Brain did not verify the complete Intercom conversation, so this draft is not ready to use. Try generating it again.",
    );
  }
  if (!state.replyCompleted) {
    throw new Error("The draft stream ended before the reply completed. Try generating it again.");
  }
  if (!state.content.trim()) throw new Error("Company Brain returned an empty draft.");
  return state.content;
}

export function selectVisibleSupportCase<T extends { id: string }>(
  visibleCases: readonly T[],
  selectedId: string,
): T | undefined {
  return visibleCases.find((item) => item.id === selectedId) ?? visibleCases[0];
}
