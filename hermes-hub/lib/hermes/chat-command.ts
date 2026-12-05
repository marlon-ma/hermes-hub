import { createHash } from "node:crypto";
import { RuntimeSseFrames } from "./runtime-sse.ts";

const COMMAND_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type RuntimeChatCommandState =
  | "accepted"
  | "running"
  | "stopping"
  | "succeeded"
  | "failed"
  | "blocked"
  | "cancelled"
  | "resolved"
  | "uncertain";

export type ChatCommandClaim = {
  assistantMessageId: string | null;
  blockingCommandId: string | null;
  disposition: "blocked" | "started" | "reused";
  runtimeId: string;
  runtimeProfile: string | null;
  runtimeRunId: string | null;
  state: RuntimeChatCommandState;
};

const COMMAND_STATES = new Set<RuntimeChatCommandState>([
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

const CHAT_COMMAND_PROTOCOL_VERSION = 2;
const RUNTIME_MESSAGE_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const RUNTIME_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RUNTIME_PROFILE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export function isChatCommandId(value: unknown): value is string {
  return typeof value === "string" && COMMAND_ID.test(value);
}

export function chatCommandDigest(input: {
  attachments: Array<{ dataUrl: string; mimeType: string; name?: string }>;
  message: string;
  model: string;
  provider: string;
  sessionId: string;
  targetScopeHash: string;
  title: string;
  goalMode: boolean;
}): string {
  const canonical = JSON.stringify({
    attachments: input.attachments.map((attachment) => ({
      dataUrl: attachment.dataUrl,
      mimeType: attachment.mimeType,
      name: attachment.name ?? "",
    })),
    message: input.message,
    model: input.model,
    goalMode: input.goalMode,
    provider: input.provider,
    protocolVersion: CHAT_COMMAND_PROTOCOL_VERSION,
    sessionId: input.sessionId,
    targetScopeHash: input.targetScopeHash,
    title: input.title,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

const GOAL_CONTRACT = [
  "Bounded Goal Mode is active.",
  "Continue working within the runtime's configured turn, time, token, and tool limits until the objective is verified complete or genuinely blocked.",
  "Before claiming completion, inspect the result and run every safe validation available for the work. Do not treat a budget or timeout as success.",
  "End the final response with exactly one status line:",
  "HERMES_GOAL_STATUS: complete",
  "or, when completion requires missing authority or input:",
  "HERMES_GOAL_STATUS: blocked",
].join("\n");

export function boundedGoalInstructions(): string {
  return GOAL_CONTRACT;
}

export type GoalTerminalStatus = "complete" | "blocked";

export function goalTerminalStatus(content: string): GoalTerminalStatus | null {
  const lastLine = content.trimEnd().split("\n").at(-1)?.trim() ?? "";
  const match = /^HERMES_GOAL_STATUS:\s*(complete|blocked)$/i.exec(lastLine);
  return match ? (match[1].toLowerCase() as GoalTerminalStatus) : null;
}

export function stripGoalTerminalStatus(content: string): string {
  return goalTerminalStatus(content) ? content.trimEnd().split("\n").slice(0, -1).join("\n").trimEnd() : content;
}

export function chatSessionDigest(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex");
}

export function chatTargetScopeDigest(scope: string): string {
  return createHash("sha256").update(scope).digest("hex");
}

export function chatCommandRegistryKey(userId: string, commandId: string): string {
  return `${userId}:${commandId}`;
}

export function selectPersistedAssistantMessageId(
  beforeMessageIds: ReadonlySet<string>,
  afterMessages: ReadonlyArray<{ id: string; role: "assistant" | "user" }>,
): string | null {
  const candidates = afterMessages.filter((message) =>
    message.role === "assistant" && !beforeMessageIds.has(message.id)
  );
  return candidates.at(-1)?.id ?? null;
}

export type ChatCommandCompletion = {
  outcome: RuntimeChatCommandState;
  persisted: boolean;
  executorStopped?: boolean;
};

export type LiveChatCommand = {
  controller: AbortController;
  finished?: Promise<ChatCommandCompletion>;
  runtimeControl?: RuntimeRunControl;
};

export type RuntimeRunStopResult = {
  status: "cancelled" | "completed" | "failed" | "stopping";
  toolActivity: boolean;
};

/** Execution acknowledgement and effects review are independent facts. */
export function runtimeStopAcknowledgment(
  snapshot: { status: string } | null,
  completion?: ChatCommandCompletion | null,
): { executorStopped?: true } {
  return snapshot?.status === "cancelled" || completion?.executorStopped === true
    ? { executorStopped: true }
    : {};
}

/** A cancelled executor may release the writer barrier only when neither the
 * live SSE nor the runtime's durable run status observed tool activity. The
 * runtime observation matters when a transport gap hid tool events from Hub. */
export function acknowledgedCancellationHasNoObservedEffects(input: {
  runtimeCancellationProven: boolean;
  runtimeToolActivity: boolean;
  streamToolActivity: boolean;
}): boolean {
  return input.runtimeCancellationProven &&
    !input.runtimeToolActivity &&
    !input.streamToolActivity;
}

export type RuntimeRunControl = {
  runId: string;
  stop: () => Promise<RuntimeRunStopResult>;
};

export function parseChatCommandClaim(value: unknown): ChatCommandClaim {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid chat command claim response.");
  }
  const row = value as Record<string, unknown>;
  if (row.disposition !== "started" && row.disposition !== "reused" && row.disposition !== "blocked") {
    throw new Error("Invalid chat command claim disposition.");
  }
  if (typeof row.state !== "string" || !COMMAND_STATES.has(row.state as RuntimeChatCommandState)) {
    throw new Error("Invalid chat command claim state.");
  }
  const runtimeRunId = row.runtime_run_id;
  if (runtimeRunId !== null && runtimeRunId !== undefined && typeof runtimeRunId !== "string") {
    throw new Error("Invalid runtime run id in chat command claim.");
  }
  const blockingCommandId = row.blocking_command_id;
  if (blockingCommandId !== null && blockingCommandId !== undefined && !isChatCommandId(blockingCommandId)) {
    throw new Error("Invalid blocking command id in chat command claim.");
  }
  const assistantMessageId = row.assistant_message_id;
  if (
    assistantMessageId !== null && assistantMessageId !== undefined &&
    (typeof assistantMessageId !== "string" || !RUNTIME_MESSAGE_ID.test(assistantMessageId))
  ) {
    throw new Error("Invalid assistant message id in chat command claim.");
  }
  if (typeof row.runtime_id !== "string" || !RUNTIME_ID.test(row.runtime_id)) {
    throw new Error("Invalid runtime snapshot id in chat command claim.");
  }
  if (
    row.runtime_profile !== null &&
    row.runtime_profile !== undefined &&
    (typeof row.runtime_profile !== "string" || !RUNTIME_PROFILE.test(row.runtime_profile))
  ) {
    throw new Error("Invalid runtime profile snapshot in chat command claim.");
  }
  return {
    assistantMessageId: typeof assistantMessageId === "string" ? assistantMessageId : null,
    blockingCommandId: typeof blockingCommandId === "string" ? blockingCommandId : null,
    disposition: row.disposition,
    runtimeId: row.runtime_id,
    runtimeProfile: typeof row.runtime_profile === "string" ? row.runtime_profile : null,
    runtimeRunId: typeof runtimeRunId === "string" ? runtimeRunId : null,
    state: row.state as RuntimeChatCommandState,
  };
}

export class ChatCommandAbortRegistry {
  private commands = new Map<string, LiveChatCommand>();

  register(
    commandId: string,
    controller: AbortController,
    finished?: Promise<ChatCommandCompletion>,
  ): () => void {
    const command = { controller, finished };
    this.commands.set(commandId, command);
    return () => {
      if (this.commands.get(commandId) === command) this.commands.delete(commandId);
    };
  }

  get(commandId: string): LiveChatCommand | null {
    return this.commands.get(commandId) ?? null;
  }

  attachRuntimeControl(
    commandId: string,
    controller: AbortController,
    runtimeControl: RuntimeRunControl,
  ): boolean {
    const command = this.commands.get(commandId);
    if (!command || command.controller !== controller) return false;
    command.runtimeControl = runtimeControl;
    return true;
  }

  abort(commandId: string): boolean {
    const controller = this.take(commandId);
    if (!controller) return false;
    controller.abort("user_stop");
    return true;
  }

  take(commandId: string): AbortController | null {
    const command = this.commands.get(commandId);
    if (!command) return null;
    this.commands.delete(commandId);
    return command.controller;
  }
}

export type RuntimeStreamOutcomeMetadata = {
  persistedAssistantMessageId: string | null;
  runtimeCancellationEvent: boolean;
  runtimeRunId: string | null;
  runtimeToolActivity: boolean;
  streamMessageId: string | null;
};

/**
 * Observes the runtime SSE without changing it. A transport that closes before
 * a terminal frame is deliberately `uncertain`: a tool may already have made
 * an external change, so callers must never translate that into an automatic
 * retry.
 */
export class RuntimeStreamOutcomeTracker {
  private frames = new RuntimeSseFrames();
  private outcome: RuntimeChatCommandState = "uncertain";
  private uncertaintyObserved = false;
  private persistedAssistantMessageId: string | null = null;
  private runtimeCancellationEvent = false;
  private runtimeRunId: string | null = null;
  private runtimeToolActivity = false;
  private streamMessageId: string | null = null;
  private readonly options: { goalMode?: boolean };

  constructor(options: { goalMode?: boolean } = {}) {
    this.options = options;
  }

  push(chunk: Uint8Array): void {
    for (const frame of this.frames.push(chunk)) this.observeFrame(frame);
  }

  finish(): RuntimeChatCommandState {
    for (const frame of this.frames.push(undefined, true)) this.observeFrame(frame);
    return this.outcome;
  }

  metadata(): RuntimeStreamOutcomeMetadata {
    return {
      persistedAssistantMessageId: this.persistedAssistantMessageId,
      runtimeCancellationEvent: this.runtimeCancellationEvent,
      runtimeRunId: this.runtimeRunId,
      runtimeToolActivity: this.runtimeToolActivity,
      streamMessageId: this.streamMessageId,
    };
  }

  private observeFrame(frame: string): void {
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of frame.split("\n")) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (eventName === "tool.started" || eventName === "tool.completed" || eventName === "tool.failed") {
      // Runtime cancellation only proves the executor stopped; it does not
      // undo a tool that already touched an external service. Any observed
      // tool activity therefore keeps a conservative review barrier.
      this.runtimeToolActivity = true;
    }
    try {
      const payload = JSON.parse(dataLines.join("\n")) as {
        message_id?: unknown;
        persisted_message_id?: unknown;
        run_id?: unknown;
      };
      if (typeof payload.run_id === "string" && RUNTIME_MESSAGE_ID.test(payload.run_id)) {
        this.runtimeRunId ??= payload.run_id;
      }
      if (
        eventName === "assistant.completed" &&
        typeof payload.message_id === "string" &&
        RUNTIME_MESSAGE_ID.test(payload.message_id)
      ) {
        // This identifies the live SSE message only. The runtime persists
        // SessionDB messages under different ids, so replay must never use it
        // as a database pointer.
        this.streamMessageId = payload.message_id;
      }
      if (
        eventName === "assistant.completed" &&
        typeof payload.persisted_message_id === "string" &&
        RUNTIME_MESSAGE_ID.test(payload.persisted_message_id)
      ) {
        this.persistedAssistantMessageId = payload.persisted_message_id;
      }
    } catch {
      // Malformed data is handled by the outcome-specific branches below.
    }
    if (eventName === "assistant.completed" && this.options.goalMode) {
      if (this.uncertaintyObserved) return;
      let content = "";
      try {
        const payload = JSON.parse(dataLines.join("\n")) as { content?: unknown };
        content = typeof payload.content === "string" ? payload.content : "";
      } catch {}
      const status = goalTerminalStatus(content);
      if (status === "complete") this.outcome = "succeeded";
      else if (status === "blocked") this.outcome = "blocked";
      // Goal validation happens after arbitrary tools may already have run.
      // A missing self-report marker is not proof that nothing changed.
      else {
        this.outcome = "uncertain";
        this.uncertaintyObserved = true;
      }
    } else if (eventName === "assistant.completed" || (eventName === "run.completed" && !this.options.goalMode)) {
      if (!this.uncertaintyObserved) this.outcome = "succeeded";
    } else if (eventName === "error" || eventName === "run.failed" || eventName === "run.cancelled") {
      // Once runtime execution has begun, failure/cancellation does not prove
      // that an earlier write tool had no effect. Only a separately
      // acknowledged per-run Stop protocol may promote this to `cancelled`.
      this.outcome = "uncertain";
      this.uncertaintyObserved = true;
      if (eventName === "run.cancelled") this.runtimeCancellationEvent = true;
    }
  }
}

export function wrapTrackedRuntimeStream(
  source: ReadableStream<Uint8Array>,
  onOutcome: (outcome: RuntimeChatCommandState, metadata: RuntimeStreamOutcomeMetadata) => Promise<void> | void,
  options: { goalMode?: boolean; beforeForward?: (chunk: Uint8Array | undefined, final?: boolean) => Promise<void> } = {},
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  const tracker = new RuntimeStreamOutcomeTracker(options);
  let settled = false;
  let detached = false;

  async function settle(outcome: RuntimeChatCommandState): Promise<void> {
    if (settled) return;
    settled = true;
    await onOutcome(outcome, tracker.metadata());
  }

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            await options.beforeForward?.(undefined, true);
            break;
          }
          tracker.push(value);
          await options.beforeForward?.(value);
          if (!detached) controller.enqueue(value);
        }
        await settle(tracker.finish());
        if (!detached) controller.close();
      } catch (error) {
        try {
          // Preserve a terminal frame already parsed before the transport
          // failed. A Stop landing between assistant.completed and EOF must not
          // erase known success/failure evidence.
          await settle(tracker.finish());
        } finally {
          if (!detached) controller.error(error);
        }
      }
    },
    cancel() {
      // The browser is an attachment, not the owner of the run. Keep draining
      // the upstream stream so navigation or a flaky network cannot kill work
      // after a tool side effect. Explicit Stop uses the abort registry.
      detached = true;
    },
  });
}
