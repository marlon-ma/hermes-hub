import jsonPatch, { type Operation } from "fast-json-patch";
import { approvalReferenceFromResult } from "./approvals.ts";
import {
  CHAT_UI_PROTOCOL_VERSION,
  isCompanyBrainSearchTool,
  isRecord,
  parseChatUiPart,
  upsertChatUiPart,
  type ChatUiPart,
  type CompanyBrainSearchPart,
  type SubagentPart,
} from "./chat-ui-parts.ts";

export type ChatUiRuntimeEvent = {
  assistantMessageId: string;
  eventName: string;
  payload: Record<string, unknown>;
  query: string;
};

/** AG-UI event names this reducer understands. Inlined rather than imported
 *  from `@ag-ui/core`: that package pulls zod into the base chat bundle for
 *  six string constants. */
const AG_UI = {
  ACTIVITY_DELTA: "ACTIVITY_DELTA",
  ACTIVITY_SNAPSHOT: "ACTIVITY_SNAPSHOT",
  TOOL_CALL_ARGS: "TOOL_CALL_ARGS",
  TOOL_CALL_CHUNK: "TOOL_CALL_CHUNK",
  TOOL_CALL_END: "TOOL_CALL_END",
  TOOL_CALL_RESULT: "TOOL_CALL_RESULT",
  TOOL_CALL_START: "TOOL_CALL_START",
} as const;

/** Legacy api_server tool events carry a tool name but no call id. Parts they
 *  create get a per-turn sequence id under this prefix, and their completion
 *  events settle the most recent still-streaming legacy part — the same rule
 *  the composer's tool timeline uses. */
const LEGACY_CALL_PREFIX = "company-brain-search";

function record(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function toolName(payload: Record<string, unknown>): string | undefined {
  return text(payload.toolCallName) ?? text(payload.tool_call_name) ?? text(payload.tool_name) ??
    text(payload.tool) ?? text(payload.name);
}

function explicitToolCallId(payload: Record<string, unknown>): string | undefined {
  return (text(payload.toolCallId) ?? text(payload.tool_call_id))?.slice(0, 160);
}

function queryFrom(event: ChatUiRuntimeEvent): string {
  const args = record(event.payload.args) ?? record(event.payload.arguments);
  return (text(args?.query) ?? text(event.query) ?? "").slice(0, 200);
}

function isLegacyPart(part: ChatUiPart): part is CompanyBrainSearchPart {
  return part.kind === "company-brain-search" && (part.toolCallId?.startsWith(LEGACY_CALL_PREFIX) ?? false);
}

function nextLegacyCallId(parts: ChatUiPart[]): string {
  const count = parts.filter(isLegacyPart).length;
  return count === 0 ? LEGACY_CALL_PREFIX : `${LEGACY_CALL_PREFIX}-${count + 1}`;
}

function openLegacyPart(parts: ChatUiPart[]): CompanyBrainSearchPart | undefined {
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index];
    if (isLegacyPart(part) && part.phase === "streaming") return part;
  }
  return undefined;
}

function explicitPart(payload: Record<string, unknown>): ChatUiPart | null {
  const activity = record(payload.activity);
  const content = record(payload.content);
  const result = record(payload.result);
  const structured = record(payload.structuredContent) ?? record(result?.structuredContent);
  return parseChatUiPart(
    payload.part ?? activity?.part ?? content?.part ?? content?.ui ?? structured?.ui ?? result?.ui ?? payload.ui,
  );
}

function activitySnapshotPart(payload: Record<string, unknown>): ChatUiPart | null {
  const messageId = text(payload.messageId) ?? text(payload.message_id);
  const activityType = text(payload.activityType) ?? text(payload.activity_type);
  const content = record(payload.content);
  if (!messageId || !activityType || !content) return null;
  const part = parseChatUiPart(content.part ?? content.ui ?? content);
  return part ? parseChatUiPart({ ...part, activityMessageId: messageId, activityType }) : null;
}

function withoutActivityMetadata(part: ChatUiPart): ChatUiPart {
  const descriptor = { ...part };
  delete descriptor.activityMessageId;
  delete descriptor.activityType;
  return descriptor;
}

function applyActivityDelta(parts: ChatUiPart[], payload: Record<string, unknown>): ChatUiPart[] {
  const messageId = text(payload.messageId) ?? text(payload.message_id);
  const activityType = text(payload.activityType) ?? text(payload.activity_type);
  if (!messageId || !activityType || !Array.isArray(payload.patch) || payload.patch.length > 100) return parts;
  const index = parts.findIndex((part) => part.activityMessageId === messageId && part.activityType === activityType);
  if (index < 0) return parts;
  let encodedPatch: string;
  try { encodedPatch = JSON.stringify(payload.patch); } catch { return parts; }
  if (new TextEncoder().encode(encodedPatch).byteLength > 64_000) return parts;

  const patchRows = payload.patch.map(record);
  if (patchRows.some((row) => !row || typeof row.op !== "string" || typeof row.path !== "string" || row.path.length > 1_024)) {
    return parts;
  }
  const paths = patchRows.flatMap((row) => [row?.path, row?.from].filter((value): value is string => typeof value === "string"));
  const root = paths.length > 0 && paths.every((path) => path === "/part" || path.startsWith("/part/"))
    ? "part"
    : paths.length > 0 && paths.every((path) => path === "/ui" || path.startsWith("/ui/"))
      ? "ui"
      : "root";
  const descriptor = withoutActivityMetadata(parts[index]);
  const document: unknown = root === "root" ? descriptor : { [root]: descriptor };
  try {
    const patched = jsonPatch.applyPatch(document, payload.patch as Operation[], true, false, true).newDocument as unknown;
    const candidate = root === "root" ? patched : record(patched)?.[root];
    const parsed = parseChatUiPart(candidate);
    const next = parsed ? parseChatUiPart({ ...parsed, activityMessageId: messageId, activityType }) : null;
    return next
      ? upsertChatUiPart(parts.filter((_, candidateIndex) => candidateIndex !== index), next)
      : parts;
  } catch {
    return parts;
  }
}

function resultValue(payload: Record<string, unknown>): unknown {
  if (payload.result !== undefined) return payload.result;
  if (payload.structuredContent !== undefined) return payload.structuredContent;
  if (typeof payload.content === "string" && payload.content.length <= 128_000) {
    try { return JSON.parse(payload.content); } catch { return undefined; }
  }
  return undefined;
}

/** Delegation lifecycle → one card per child. Start opens it streaming;
 *  complete settles it with the child's status and summary. A complete that
 *  arrives without a start (Hub restart mid-turn) still renders as settled. */
function subagentPart(
  parts: ChatUiPart[],
  event: ChatUiRuntimeEvent,
  settled: boolean,
): SubagentPart | null {
  const payload = event.payload;
  const subagentId = text(payload.subagent_id);
  if (!subagentId) return null;
  const existing = parts.find((part): part is SubagentPart => part.kind === "subagent" && part.subagentId === subagentId);
  const status = text(payload.status) ?? (settled ? "completed" : "running");
  const failed = settled && /fail|error|timeout|cancel/i.test(status);
  const part: SubagentPart = {
    ...existing,
    id: existing?.id ?? `subagent:${subagentId}`,
    kind: "subagent",
    phase: settled ? (failed ? "failed" : "ready") : "streaming",
    presentation: "inline",
    version: CHAT_UI_PROTOCOL_VERSION,
    subagentId,
    goal: text(payload.goal) ?? existing?.goal ?? "",
    status,
  };
  // An explicit `undefined` fails the bounded-JSON check; only set what exists.
  const activityMessageId = text(payload.message_id) ?? existing?.activityMessageId;
  if (activityMessageId) part.activityMessageId = activityMessageId;
  const model = text(payload.model);
  if (model) part.model = model;
  const child = text(payload.child_session_id);
  if (child) part.childSessionId = child;
  const summary = text(payload.summary);
  if (summary) part.summary = summary;
  const tail = text(payload.output_tail);
  if (tail) part.outputTail = tail;
  if (typeof payload.tool_count === "number") part.toolCount = payload.tool_count;
  if (typeof payload.duration_seconds === "number") part.durationSeconds = payload.duration_seconds;
  if (typeof payload.cost_usd === "number") part.costUsd = payload.cost_usd;
  return parseChatUiPart(part) as SubagentPart | null;
}

function companyBrainPart(
  event: ChatUiRuntimeEvent,
  phase: CompanyBrainSearchPart["phase"],
  options: { callId: string; name?: string; result?: unknown },
): CompanyBrainSearchPart | null {
  if (!isCompanyBrainSearchTool(options.name)) return null;
  const query = queryFrom(event);
  if (query.length < 2) return null;
  return {
    id: `${event.assistantMessageId.slice(0, 80)}:${options.callId}`.slice(0, 180),
    kind: "company-brain-search",
    phase,
    presentation: "inline",
    query,
    ...(options.result === undefined ? {} : { structuredContent: options.result }),
    toolCallId: options.callId,
    version: 1,
  };
}

function settlePart(parts: ChatUiPart[], current: ChatUiPart, phase: "ready" | "failed", result?: unknown): ChatUiPart[] {
  const next = current.kind === "company-brain-search"
    ? (() => {
        const settled = { ...current };
        delete settled.argumentsBuffer;
        return result !== undefined
          ? { ...settled, phase, structuredContent: result }
          : { ...settled, phase };
      })()
    : { ...current, phase };
  return upsertChatUiPart(parts, next);
}

function settleByCallId(parts: ChatUiPart[], callId: string, phase: "ready" | "failed", result?: unknown): ChatUiPart[] {
  const current = parts.find((part) => part.toolCallId === callId);
  return current ? settlePart(parts, current, phase, result) : parts;
}

/** Legacy completion/failure: no call id, so the tool name must identify a
 *  Company Brain search (events for other tools must never touch the card),
 *  and the target is the most recent still-streaming legacy part. */
function settleLegacy(
  parts: ChatUiPart[],
  event: ChatUiRuntimeEvent,
  phase: "ready" | "failed",
  result?: unknown,
): ChatUiPart[] {
  const name = toolName(event.payload);
  if (name !== undefined && !isCompanyBrainSearchTool(name)) return parts;
  const open = openLegacyPart(parts);
  if (open) return settlePart(parts, open, phase, result);
  if (name === undefined) return parts;
  const part = companyBrainPart(event, phase, { callId: nextLegacyCallId(parts), name, result });
  return part ? upsertChatUiPart(parts, part) : parts;
}

function appendToolArguments(parts: ChatUiPart[], event: ChatUiRuntimeEvent): ChatUiPart[] {
  const id = explicitToolCallId(event.payload) ?? "tool-call";
  const index = parts.findIndex((part) => part.toolCallId === id && part.kind === "company-brain-search");
  if (index < 0 || typeof event.payload.delta !== "string") return parts;
  const current = parts[index] as CompanyBrainSearchPart;
  const argumentsBuffer = `${current.argumentsBuffer ?? ""}${event.payload.delta}`;
  if (argumentsBuffer.length > 4_000) return parts;
  let query = current.query;
  try {
    const args = record(JSON.parse(argumentsBuffer));
    query = text(args?.query)?.slice(0, 200) ?? query;
  } catch {}
  return upsertChatUiPart(parts, { ...current, argumentsBuffer, query });
}

/** Marks every still-streaming part failed. Called when a turn ends without
 *  the runtime settling its tool calls (Stop, dropped stream, run failure). */
export function failStreamingChatUiParts(parts: ChatUiPart[] | undefined): ChatUiPart[] | undefined {
  if (!parts?.some((part) => part.phase === "streaming")) return parts;
  return parts.map((part) => {
    if (part.phase !== "streaming") return part;
    const failed = { ...part, phase: "failed" as const };
    if (failed.kind === "company-brain-search") delete failed.argumentsBuffer;
    return failed;
  });
}

export function reduceChatUiRuntimeEvent(
  parts: ChatUiPart[] | undefined,
  event: ChatUiRuntimeEvent,
): ChatUiPart[] {
  const current = parts ?? [];
  // AG-UI streams typed payloads under a generic `message` event; a `type`
  // field on a named Hermes event is payload data, not routing.
  const name = event.eventName === "message" ? (text(event.payload.type) ?? event.eventName) : event.eventName;

  if (name === "tool.completed" || name === "tool.failed" || name === AG_UI.TOOL_CALL_RESULT) {
    const reference = approvalReferenceFromResult(resultValue(event.payload)) ?? approvalReferenceFromResult(event.payload);
    if (reference) return upsertChatUiPart(current, {
      id: `approval:${reference}`, kind: "approval", reference,
      phase: "ready", presentation: "inline", version: CHAT_UI_PROTOCOL_VERSION,
    });
  }

  if (name === "ui.removed" || name === "UI_PART_REMOVED") {
    const id = text(event.payload.id);
    if (!id) return current;
    const next = current.filter((part) => part.id !== id && part.activityMessageId !== id);
    return next.length === current.length ? current : next;
  }

  if (name === AG_UI.ACTIVITY_SNAPSHOT) {
    const part = activitySnapshotPart(event.payload);
    if (!part) return current;
    const existing = current.find((candidate) => candidate.activityMessageId === part.activityMessageId);
    if (existing && event.payload.replace === false) return current;
    const withoutPrior = existing ? current.filter((candidate) => candidate !== existing) : current;
    return upsertChatUiPart(withoutPrior, part);
  }

  if (name === AG_UI.ACTIVITY_DELTA) {
    return applyActivityDelta(current, event.payload);
  }

  if (name === "ui.part" || name === "ui.updated" || name === "UI_PART") {
    const part = explicitPart(event.payload);
    return part ? upsertChatUiPart(current, part) : current;
  }

  if (name === "subagent.start" || name === "subagent.complete") {
    const part = subagentPart(current, event, name === "subagent.complete");
    return part ? upsertChatUiPart(current, part) : current;
  }

  if (name === "tool.started") {
    const tool = toolName(event.payload);
    if (!isCompanyBrainSearchTool(tool)) return current;
    const explicitId = explicitToolCallId(event.payload);
    if (!explicitId) {
      // Duplicate delivery of the same legacy start must not open a second card.
      const open = openLegacyPart(current);
      if (open && open.query === queryFrom(event)) return current;
    }
    const part = companyBrainPart(event, "streaming", { callId: explicitId ?? nextLegacyCallId(current), name: tool });
    return part ? upsertChatUiPart(current, part) : current;
  }

  if (name === AG_UI.TOOL_CALL_START) {
    const part = companyBrainPart(event, "streaming", {
      callId: explicitToolCallId(event.payload) ?? "tool-call",
      name: toolName(event.payload),
    });
    return part ? upsertChatUiPart(current, part) : current;
  }

  if (name === AG_UI.TOOL_CALL_ARGS) {
    return appendToolArguments(current, event);
  }

  if (name === AG_UI.TOOL_CALL_CHUNK) {
    const id = explicitToolCallId(event.payload) ?? "tool-call";
    const alreadyStarted = current.some((part) => part.toolCallId === id);
    const started = toolName(event.payload) && !alreadyStarted
      ? (() => {
          const part = companyBrainPart(event, "streaming", { callId: id, name: toolName(event.payload) });
          return part ? upsertChatUiPart(current, part) : current;
        })()
      : current;
    return appendToolArguments(started, event);
  }

  if (name === "tool.failed") {
    const explicitId = explicitToolCallId(event.payload);
    if (explicitId) return settleByCallId(current, explicitId, "failed");
    return settleLegacy(current, event, "failed");
  }

  if (name === "tool.completed" || name === AG_UI.TOOL_CALL_RESULT) {
    const explicit = explicitPart(event.payload);
    if (explicit) return upsertChatUiPart(current, explicit);
    const result = resultValue(event.payload);
    const explicitId = explicitToolCallId(event.payload);
    if (name === "tool.completed" && !explicitId) return settleLegacy(current, event, "ready", result);
    const id = explicitId ?? "tool-call";
    const settled = settleByCallId(current, id, "ready", result);
    if (settled !== current) return settled;
    const part = companyBrainPart(event, "ready", { callId: id, name: toolName(event.payload), result });
    return part ? upsertChatUiPart(current, part) : current;
  }

  if (name === AG_UI.TOOL_CALL_END && event.payload.error !== undefined) {
    return settleByCallId(current, explicitToolCallId(event.payload) ?? "tool-call", "failed");
  }

  return current;
}
