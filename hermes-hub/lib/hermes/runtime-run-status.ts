export type RuntimeRunStatus =
  | "queued"
  | "running"
  | "waiting_for_approval"
  | "stopping"
  | "finalizing"
  | "cancelled"
  | "completed"
  | "failed";

export type RuntimeRunStatusSnapshot = {
  output?: string;
  persistedMessageId: string | null;
  status: RuntimeRunStatus;
  toolActivity: boolean;
};

const STATUSES = new Set<RuntimeRunStatus>([
  "queued",
  "running",
  "waiting_for_approval",
  "stopping",
  "finalizing",
  "cancelled",
  "completed",
  "failed",
]);

/** Parse the session-chat-v1 control record fail-closed. `tool_activity` is
 * mandatory: treating an older/malformed runtime's missing evidence as false
 * could release the single-writer barrier after an effectful Stop. */
export function parseRuntimeRunStatusSnapshot(value: unknown): RuntimeRunStatusSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Runtime returned an invalid run status payload.");
  }
  const body = value as Record<string, unknown>;
  if (typeof body.status !== "string" || !STATUSES.has(body.status as RuntimeRunStatus)) {
    throw new Error("Runtime returned an invalid run status.");
  }
  const persistedMessageId = body.persisted_message_id;
  if (
    persistedMessageId !== undefined && persistedMessageId !== null &&
    (typeof persistedMessageId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(persistedMessageId))
  ) {
    throw new Error("Runtime returned an invalid persisted message id.");
  }
  if (body.output !== undefined && typeof body.output !== "string") {
    throw new Error("Runtime returned an invalid run output.");
  }
  if (typeof body.tool_activity !== "boolean") {
    throw new Error("Runtime returned invalid tool activity metadata.");
  }
  return {
    ...(typeof body.output === "string" ? { output: body.output } : {}),
    persistedMessageId: typeof persistedMessageId === "string" ? persistedMessageId : null,
    status: body.status as RuntimeRunStatus,
    toolActivity: body.tool_activity,
  };
}
