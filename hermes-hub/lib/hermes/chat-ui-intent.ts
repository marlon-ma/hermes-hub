export type ChatUiIntentSource = "native" | "a2ui" | "mcp-app";
export type ChatUiIntent = {
  action: string;
  label: string;
  payload: unknown;
  source: ChatUiIntentSource;
  sourceComponentId?: string;
  surfaceId: string;
};

const ACTION = /^[A-Za-z][A-Za-z0-9._:-]{0,79}$/;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,179}$/;
const SOURCES = new Set<ChatUiIntentSource>(["native", "a2ui", "mcp-app"]);
const MAX_PAYLOAD_BYTES = 12_000;
const MAX_DEPTH = 8;
const MAX_NODES = 1_000;

function safeUrl(value: string): boolean {
  if (value.startsWith("/")) return !value.startsWith("//");
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

function inspectJson(value: unknown): boolean {
  let nodes = 0;
  const seen = new Set<object>();
  function walk(candidate: unknown, depth: number, key = ""): boolean {
    nodes += 1;
    if (nodes > MAX_NODES || depth > MAX_DEPTH) return false;
    if (candidate === null || typeof candidate === "boolean") return true;
    if (typeof candidate === "number") return Number.isFinite(candidate);
    if (typeof candidate === "string") {
      return !/(?:url|href)$/i.test(key) || safeUrl(candidate);
    }
    if (typeof candidate !== "object" || seen.has(candidate)) return false;
    seen.add(candidate);
    if (Array.isArray(candidate)) return candidate.length <= 200 && candidate.every((item) => walk(item, depth + 1));
    const prototype = Object.getPrototypeOf(candidate);
    if (prototype !== Object.prototype && prototype !== null) return false;
    const entries = Object.entries(candidate as Record<string, unknown>);
    return entries.length <= 100 && entries.every(([childKey, item]) =>
      childKey.length <= 100 && walk(item, depth + 1, childKey)
    );
  }
  if (!walk(value, 0)) return false;
  try {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength <= MAX_PAYLOAD_BYTES;
  } catch {
    return false;
  }
}

export function parseChatUiIntent(value: unknown): ChatUiIntent | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (typeof row.action !== "string" || !ACTION.test(row.action)) return null;
  if (typeof row.label !== "string" || !row.label.trim() || row.label.length > 80) return null;
  if (typeof row.source !== "string" || !SOURCES.has(row.source as ChatUiIntentSource)) return null;
  if (typeof row.surfaceId !== "string" || !IDENTIFIER.test(row.surfaceId)) return null;
  if (row.sourceComponentId !== undefined && (
    typeof row.sourceComponentId !== "string" || !IDENTIFIER.test(row.sourceComponentId)
  )) return null;
  const payload = row.payload ?? {};
  if (!inspectJson(payload)) return null;
  return {
    action: row.action,
    label: row.label.trim(),
    payload,
    source: row.source as ChatUiIntentSource,
    ...(typeof row.sourceComponentId === "string" ? { sourceComponentId: row.sourceComponentId } : {}),
    surfaceId: row.surfaceId,
  };
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, sortJson(item)]),
  );
}

export function buildChatUiIntentPrompt(value: unknown): string | null {
  const intent = parseChatUiIntent(value);
  if (!intent) return null;
  const prompt = [
    `[Interactive action: ${intent.label}]`,
    `Source: ${intent.source}`,
    `Surface: ${intent.surfaceId}`,
    `Action: ${intent.action}`,
    "Payload:",
    JSON.stringify(sortJson(intent.payload)),
  ].join("\n");
  return prompt.length <= 6_000 ? prompt : null;
}
