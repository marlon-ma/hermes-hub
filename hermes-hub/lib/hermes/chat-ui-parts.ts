export const CHAT_UI_PROTOCOL_VERSION = 1 as const;
export const MAX_CHAT_UI_PARTS = 12;
export const MAX_CHAT_UI_PART_BYTES = 128_000;
export const MAX_A2UI_MESSAGES = 64;
const MAX_VALUE_DEPTH = 12;
const MAX_VALUE_NODES = 4_000;

export type ChatUiPhase = "streaming" | "ready" | "failed";
export type ChatUiPresentation = "inline" | "carousel" | "fullscreen" | "pip";

type ChatUiPartBase = {
  activityMessageId?: string;
  activityType?: string;
  id: string;
  phase: ChatUiPhase;
  presentation: ChatUiPresentation;
  title?: string;
  toolCallId?: string;
  version: typeof CHAT_UI_PROTOCOL_VERSION;
};

export type CompanyBrainSearchPart = ChatUiPartBase & {
  argumentsBuffer?: string;
  kind: "company-brain-search";
  query: string;
  structuredContent?: unknown;
};

export type A2UiPart = ChatUiPartBase & {
  kind: "a2ui";
  messages: unknown[];
  surfaceId: string;
};

export type McpAppPart = ChatUiPartBase & {
  html?: string;
  kind: "mcp-app";
  metadata?: Record<string, unknown>;
  resourceUri: string;
  toolInput?: unknown;
  toolResult?: unknown;
};

/** A delegated child (upstream delegate_task) as the session-chat stream
 *  reports it: `subagent.start` opens the card, `subagent.complete` settles
 *  it. Steering rides POST /api/hermes/chat/{commandId}/subagents/{id}. */
export type SubagentPart = ChatUiPartBase & {
  childSessionId?: string;
  costUsd?: number;
  durationSeconds?: number;
  goal: string;
  kind: "subagent";
  model?: string;
  outputTail?: string;
  status: string;
  subagentId: string;
  summary?: string;
  toolCount?: number;
};

export type ApprovalPart = ChatUiPartBase & { kind: "approval"; reference: string };

export type ChatUiPart = CompanyBrainSearchPart | A2UiPart | McpAppPart | SubagentPart | ApprovalPart;

const PHASES = new Set<ChatUiPhase>(["streaming", "ready", "failed"]);
export const PRESENTATIONS = new Set<ChatUiPresentation>(["inline", "carousel", "fullscreen", "pip"]);
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,179}$/;
const SHORT_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isBoundedJson(value: unknown): boolean {
  let nodes = 0;
  const seen = new Set<object>();

  function walk(candidate: unknown, depth: number): boolean {
    nodes += 1;
    if (nodes > MAX_VALUE_NODES || depth > MAX_VALUE_DEPTH) return false;
    if (candidate === null || typeof candidate === "string" || typeof candidate === "boolean") return true;
    if (typeof candidate === "number") return Number.isFinite(candidate);
    if (typeof candidate !== "object") return false;
    if (seen.has(candidate)) return false;
    seen.add(candidate);
    if (Array.isArray(candidate)) {
      if (candidate.length > MAX_VALUE_NODES) return false;
      return candidate.every((item) => walk(item, depth + 1));
    }
    const prototype = Object.getPrototypeOf(candidate);
    if (prototype !== Object.prototype && prototype !== null) return false;
    const entries = Object.entries(candidate as Record<string, unknown>);
    if (entries.length > 256) return false;
    return entries.every(([key, item]) => key.length <= 160 && walk(item, depth + 1));
  }

  if (!walk(value, 0)) return false;
  try {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength <= MAX_CHAT_UI_PART_BYTES;
  } catch {
    return false;
  }
}

function validBase(row: Record<string, unknown>): boolean {
  return row.version === CHAT_UI_PROTOCOL_VERSION &&
    typeof row.id === "string" && IDENTIFIER.test(row.id) &&
    typeof row.phase === "string" && PHASES.has(row.phase as ChatUiPhase) &&
    typeof row.presentation === "string" && PRESENTATIONS.has(row.presentation as ChatUiPresentation) &&
    (row.activityMessageId === undefined || (typeof row.activityMessageId === "string" && SHORT_IDENTIFIER.test(row.activityMessageId))) &&
    (row.activityType === undefined || (typeof row.activityType === "string" && SHORT_IDENTIFIER.test(row.activityType))) &&
    (row.title === undefined || (typeof row.title === "string" && row.title.trim().length > 0 && row.title.length <= 120)) &&
    (row.toolCallId === undefined || (typeof row.toolCallId === "string" && SHORT_IDENTIFIER.test(row.toolCallId)));
}

export function parseChatUiPart(value: unknown): ChatUiPart | null {
  if (!isRecord(value) || !validBase(value) || !isBoundedJson(value)) return null;
  if (value.kind === "approval") {
    if (typeof value.reference !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.reference)) return null;
    const allowed = new Set(["kind", "reference", "id", "phase", "presentation", "version", "title", "toolCallId", "activityMessageId", "activityType"]);
    if (Object.keys(value).some((key) => !allowed.has(key))) return null;
    return value as ApprovalPart;
  }
  if (value.kind === "company-brain-search") {
    if (typeof value.query !== "string" || value.query.trim().length < 2 || value.query.length > 200) return null;
    if (value.argumentsBuffer !== undefined &&
        (typeof value.argumentsBuffer !== "string" || value.argumentsBuffer.length > 4_000)) return null;
    return value as CompanyBrainSearchPart;
  }
  if (value.kind === "a2ui") {
    if (typeof value.surfaceId !== "string" || !SHORT_IDENTIFIER.test(value.surfaceId)) return null;
    if (!Array.isArray(value.messages) || value.messages.length > MAX_A2UI_MESSAGES) return null;
    return value as A2UiPart;
  }
  if (value.kind === "mcp-app") {
    if (typeof value.resourceUri !== "string" || value.resourceUri.length > 2_048) return null;
    if (value.html !== undefined && (typeof value.html !== "string" || value.html.length > 200_000)) return null;
    if (value.metadata !== undefined && !isRecord(value.metadata)) return null;
    return value as McpAppPart;
  }
  if (value.kind === "subagent") {
    if (typeof value.subagentId !== "string" || !SHORT_IDENTIFIER.test(value.subagentId)) return null;
    if (typeof value.goal !== "string" || value.goal.length > 4_000) return null;
    if (typeof value.status !== "string" || value.status.length > 40) return null;
    if (value.summary !== undefined && (typeof value.summary !== "string" || value.summary.length > 8_000)) return null;
    if (value.outputTail !== undefined && (typeof value.outputTail !== "string" || value.outputTail.length > 8_000)) return null;
    return value as SubagentPart;
  }
  return null;
}

export function isCompanyBrainSearchTool(name: string | undefined): boolean {
  if (!name) return false;
  const normalized = name.toLowerCase();
  return normalized.includes("brain-search") || normalized.includes("brain_search");
}

export function upsertChatUiPart(parts: ChatUiPart[] | undefined, part: ChatUiPart): ChatUiPart[] {
  const current = parts ?? [];
  const index = current.findIndex((candidate) => candidate.id === part.id);
  if (index < 0) return current.length >= MAX_CHAT_UI_PARTS ? current : [...current, part];
  if (current[index] === part || JSON.stringify(current[index]) === JSON.stringify(part)) return current;
  return current.map((candidate, candidateIndex) => candidateIndex === index ? part : candidate);
}
