import { consumeRuntimeSse } from "./runtime-sse.ts";
import { runtimeFailureMessage } from "./runtime-event.ts";
import {
  completeSupportDraft,
  initialSupportDraftStreamState,
  reduceSupportDraftStream,
} from "./support-draft.ts";

export type SupportDraftState = {
  content: string;
  error: string | null;
  running: boolean;
  verified: boolean;
};

type SupportReplyPayload = {
  content?: string;
  delta?: string;
  message?: string;
  tool?: string;
  tool_name?: string;
  args?: unknown;
};

async function requireResponse(response: Response, fallback: string) {
  if (response.ok && response.body) return;
  const payload = await response.json().catch(() => undefined) as { error?: string } | undefined;
  throw new Error(payload?.error || fallback);
}

/** The diagnosis is complete only after its terminal reply, never merely EOF. */
export async function consumeSupportAnalysis(
  response: Response,
  onChange: (content: string) => void,
): Promise<string> {
  await requireResponse(response, "Analysis could not start.");
  let content = "";
  let completed = false;
  await consumeRuntimeSse<SupportReplyPayload>(response, ({ eventName, payload }) => {
    const failure = runtimeFailureMessage(eventName, payload, "Analysis failed. Please try again.");
    if (failure) throw new Error(failure);
    if (eventName === "assistant.delta" && typeof payload.delta === "string") {
      content += payload.delta;
      onChange(content);
    } else if (eventName === "assistant.completed" && typeof payload.content === "string") {
      content = payload.content;
      completed = true;
      onChange(content);
    }
  });
  if (!completed) throw new Error("The analysis stream ended before the reply completed. Please try again.");
  if (!content.trim()) throw new Error("Analysis returned an empty reply. Please try again.");
  return content;
}

/** Shared by both support entry points; no reply/send endpoint is invoked. */
export async function generateSupportDraft(
  supportCase: { id: string; subject: string; customer: string; preview: string },
  onChange: (state: SupportDraftState) => void,
  recoveryPrincipal: string,
  signal?: AbortSignal,
) {
  const prompt = [
    "You are the Stack Customer Support Agent in draft-only mode.",
    `Use intercom_get_conversation with conversation_id ${supportCase.id} to read the complete thread.`,
    "Use Company Brain knowledge to prepare an accurate response. Never call a write, reply, assign, tag, close, or update tool.",
    "Return only the suggested customer-facing reply. Do not claim that an action was completed unless the evidence confirms it.",
    `Customer: ${supportCase.customer}`,
    `Subject: ${supportCase.subject}`,
    `Latest visible message: ${supportCase.preview}`,
  ].join("\n");
  const response = await fetch("/api/hermes/chat", {
    body: JSON.stringify({
      commandId: crypto.randomUUID(),
      conversationId: `support_${supportCase.id}`,
      message: prompt,
      workspaceMode: "company",
      recoveryPrincipal,
    }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
    signal,
  });
  await requireResponse(response, "Company Brain could not generate a draft.");

  let state = initialSupportDraftStreamState(supportCase.id);
  await consumeRuntimeSse<SupportReplyPayload>(response, ({ eventName, payload }) => {
    if (signal?.aborted) throw new DOMException("aborted", "AbortError");
    const failure = runtimeFailureMessage(eventName, payload, "Company Brain stopped unexpectedly.");
    if (failure) throw new Error(failure);
    const next = reduceSupportDraftStream(state, eventName, payload);
    if (next === state) return;
    state = next;
    onChange({ content: state.content, error: null, running: true, verified: state.intercomConversationVerified });
  });
  if (signal?.aborted) throw new DOMException("aborted", "AbortError");
  const content = completeSupportDraft(state);
  onChange({ content, error: null, running: false, verified: true });
}
