export type ChatCommandStatusState =
  | "accepted"
  | "running"
  | "stopping"
  | "succeeded"
  | "failed"
  | "blocked"
  | "cancelled"
  | "resolved"
  | "uncertain";

export type ChatCommandStatus = {
  answer?: string;
  assistantMessageId?: string;
  commandId: string;
  reviewed?: boolean;
  state: ChatCommandStatusState;
};

export type ChatCommandResolution = (
  | { kind: "pending" }
  | { kind: "admission_unknown" }
  | { answer: string; kind: "succeeded" }
  | { answer?: string; kind: "blocked" }
  | { kind: "failed" }
  | { kind: "cancelled" }
  | { kind: "uncertain" }
  | { kind: "resolved" }
  | { kind: "result_unavailable" }
) & { assistantMessageId?: string };

const STATES = new Set<ChatCommandStatusState>([
  "accepted",
  "running",
  "stopping",
  "succeeded",
  "failed",
  "blocked",
  "cancelled",
  "resolved",
  "uncertain",
]);
const COMMAND_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isClientChatCommandId(value: unknown): value is string {
  return typeof value === "string" && COMMAND_ID.test(value);
}

export function parseChatCommandStatus(value: unknown): ChatCommandStatus {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid chat command status response.");
  }
  const row = value as Record<string, unknown>;
  if (!isClientChatCommandId(row.commandId)) {
    throw new Error("Invalid chat command id in status response.");
  }
  if (typeof row.state !== "string" || !STATES.has(row.state as ChatCommandStatusState)) {
    throw new Error("Invalid chat command state in status response.");
  }
  if (row.answer !== undefined && typeof row.answer !== "string") {
    throw new Error("Invalid chat command answer in status response.");
  }
  if (row.reviewed !== undefined && typeof row.reviewed !== "boolean") {
    throw new Error("Invalid chat command review status in response.");
  }
  if (row.assistantMessageId !== undefined && (
    typeof row.assistantMessageId !== "string" ||
    !/^[A-Za-z0-9._:-]{1,180}$/.test(row.assistantMessageId)
  )) {
    throw new Error("Invalid assistant message id in status response.");
  }
  return {
    ...(typeof row.answer === "string" ? { answer: row.answer } : {}),
    ...(typeof row.assistantMessageId === "string" ? { assistantMessageId: row.assistantMessageId } : {}),
    commandId: row.commandId,
    ...(typeof row.reviewed === "boolean" ? { reviewed: row.reviewed } : {}),
    state: row.state as ChatCommandStatusState,
  };
}

export function classifyChatCommandStatus(status: ChatCommandStatus): ChatCommandResolution {
  const pointer = status.assistantMessageId
    ? { assistantMessageId: status.assistantMessageId }
    : {};
  switch (status.state) {
    case "accepted":
    case "running":
    case "stopping":
      return { kind: "pending" };
    case "succeeded":
      return status.answer
        ? { ...pointer, answer: status.answer, kind: "succeeded" }
        : status.reviewed ? { ...pointer, kind: "resolved" } : { ...pointer, kind: "result_unavailable" };
    case "blocked":
      return status.answer
        ? { ...pointer, answer: status.answer, kind: "blocked" }
        : status.reviewed ? { ...pointer, kind: "resolved" } : { ...pointer, kind: "result_unavailable" };
    case "failed":
      return { kind: "failed" };
    case "cancelled":
      return { kind: "cancelled" };
    case "uncertain":
      return { kind: "uncertain" };
    case "resolved":
      return { kind: "resolved" };
  }
}

export function retainsCommandIdentity(resolution: ChatCommandResolution): boolean {
  return resolution.kind === "pending" ||
    resolution.kind === "admission_unknown" ||
    resolution.kind === "uncertain" ||
    resolution.kind === "result_unavailable";
}

/**
 * True only after the command-specific status endpoint has returned a ledger
 * terminal. `uncertain` and `result_unavailable` are terminal evidence too;
 * they are not success, but they must replace optimistic stream evidence and
 * retain the command identity for explicit recovery.
 */
export function isAuthoritativeTerminalResolution(resolution: ChatCommandResolution): boolean {
  return resolution.kind !== "pending" && resolution.kind !== "admission_unknown";
}

export type StopResponseDisposition = "confirmed" | "reconcile" | "uncertain" | "unconfirmed";

export function classifyStopResponse(input: {
  ok: boolean;
  state?: string;
  status: number;
}): StopResponseDisposition {
  if (input.ok && input.state === "cancelled") return "confirmed";
  if (input.state === "uncertain") return "uncertain";
  if (input.status === 409 && input.state) return "reconcile";
  return "unconfirmed";
}

export function acknowledgementSucceeded(input: {
  ok: boolean;
  state?: string;
  status: number;
}): boolean {
  return input.state === "resolved" && (input.ok || input.status === 409);
}
