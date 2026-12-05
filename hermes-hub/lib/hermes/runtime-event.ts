export type RuntimeFailurePayload = {
  message?: string;
};

export function isRuntimeReplyTerminal(eventName: string): boolean {
  return eventName === "assistant.completed";
}

export function runtimeFailureMessage(
  eventName: string,
  payload: RuntimeFailurePayload,
  fallback: string,
): string | null {
  if (eventName === "run.cancelled") return payload.message || "The runtime cancelled this run.";
  return eventName === "error" || eventName === "run.failed" ? payload.message || fallback : null;
}
