import { MAX_CHAT_UI_PARTS, parseChatUiPart, type ChatUiPart } from "./chat-ui-parts.ts";

const STORAGE_VERSION = 1 as const;
const STORAGE_PREFIX = "hermes-chat-ui:v1";
const MAX_STORED_MESSAGES = 100;
const MAX_STORAGE_BYTES = 512_000;
/** Budget across every conversation record so stale UI caches can never crowd
 *  out the recovery-critical writes (durable command ids, drafts) that share
 *  the ~5MB origin quota. */
export const MAX_TOTAL_CHAT_UI_STORAGE_BYTES = 1_500_000;
export const CHAT_UI_STORAGE_TTL_MS = 30 * 24 * 60 * 60 * 1_000;

export type ChatUiStorageScope = {
  agentId?: string;
  conversationId: string;
  recoveryPrincipal: string;
  workspaceMode: "company" | "personal";
};

type StoredEntry = { parts: ChatUiPart[]; updatedAt: number };
type StoredRecord = {
  messages: Record<string, StoredEntry>;
  version: typeof STORAGE_VERSION;
};

/** `window.localStorage` itself throws in browsers that block site data
 *  (Safari "Block all cookies", some private modes). Callers must treat a
 *  missing store as "no replay", never as an error. */
export function chatUiBrowserStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function chatUiStorageKey(scope: ChatUiStorageScope): string {
  return [
    STORAGE_PREFIX,
    encodeURIComponent(scope.recoveryPrincipal),
    scope.workspaceMode,
    encodeURIComponent(scope.agentId ?? "workspace"),
    encodeURIComponent(scope.conversationId),
  ].join(":");
}

function validMessageId(value: string): boolean {
  return value.length > 0 && value.length <= 180 && /^[A-Za-z0-9._:-]+$/.test(value);
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function serialize(record: StoredRecord): string | null {
  try {
    const value = JSON.stringify(record);
    return byteLength(value) <= MAX_STORAGE_BYTES ? value : null;
  } catch {
    return null;
  }
}

function parseRecord(value: string): StoredRecord | null {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const row = parsed as Record<string, unknown>;
    if (row.version !== STORAGE_VERSION || !row.messages || typeof row.messages !== "object" || Array.isArray(row.messages)) {
      return null;
    }
    const messages: Record<string, StoredEntry> = {};
    const entries = Object.entries(row.messages as Record<string, unknown>);
    if (entries.length > MAX_STORED_MESSAGES) return null;
    for (const [messageId, rawEntry] of entries) {
      if (!validMessageId(messageId) || !rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) return null;
      const entry = rawEntry as Record<string, unknown>;
      if (!Number.isFinite(entry.updatedAt) || typeof entry.updatedAt !== "number" ||
          !Array.isArray(entry.parts) || entry.parts.length > MAX_CHAT_UI_PARTS) return null;
      const parts = entry.parts.map(parseChatUiPart);
      if (parts.some((part) => part === null)) return null;
      messages[messageId] = { parts: parts as ChatUiPart[], updatedAt: entry.updatedAt };
    }
    return { messages, version: STORAGE_VERSION };
  } catch {
    return null;
  }
}

function getItem(storage: Storage, key: string): string | null {
  try { return storage.getItem(key); } catch { return null; }
}

function setItem(storage: Storage, key: string, value: string): boolean {
  try { storage.setItem(key, value); return true; } catch { return false; }
}

function removeItem(storage: Storage, key: string): void {
  try { storage.removeItem(key); } catch {}
}

function readRecord(storage: Storage, key: string): StoredRecord | null {
  const value = getItem(storage, key);
  if (value === null) return { messages: {}, version: STORAGE_VERSION };
  if (byteLength(value) > MAX_STORAGE_BYTES) {
    removeItem(storage, key);
    return null;
  }
  const record = parseRecord(value);
  if (!record) removeItem(storage, key);
  return record;
}

function pruneExpired(record: StoredRecord, now: number): boolean {
  let changed = false;
  for (const [messageId, entry] of Object.entries(record.messages)) {
    if (now - entry.updatedAt > CHAT_UI_STORAGE_TTL_MS) {
      delete record.messages[messageId];
      changed = true;
    }
  }
  return changed;
}

function persistRecord(storage: Storage, key: string, record: StoredRecord): boolean {
  if (Object.keys(record.messages).length === 0) {
    removeItem(storage, key);
    return true;
  }
  const encoded = serialize(record);
  if (!encoded) return false;
  return setItem(storage, key, encoded);
}

/** Reads every replayable part for one conversation in a single parse. */
export function readChatUiConversation(
  storage: Storage,
  scope: ChatUiStorageScope,
  now = Date.now(),
): Record<string, ChatUiPart[]> {
  const key = chatUiStorageKey(scope);
  const record = readRecord(storage, key);
  if (!record) return {};
  if (pruneExpired(record, now)) persistRecord(storage, key, record);
  return Object.fromEntries(
    Object.entries(record.messages).map(([messageId, entry]) => [messageId, entry.parts]),
  );
}

export function readChatUiParts(
  storage: Storage,
  scope: ChatUiStorageScope,
  assistantMessageId: string,
  now = Date.now(),
): ChatUiPart[] {
  if (!validMessageId(assistantMessageId)) return [];
  return readChatUiConversation(storage, scope, now)[assistantMessageId] ?? [];
}

type StoredKeyInfo = { bytes: number; key: string; newestAt: number };

function listStoredKeys(storage: Storage): StoredKeyInfo[] {
  const keys: StoredKeyInfo[] = [];
  let length = 0;
  try { length = storage.length; } catch { return keys; }
  for (let index = 0; index < length; index += 1) {
    let key: string | null = null;
    try { key = storage.key(index); } catch { continue; }
    if (!key || !key.startsWith(`${STORAGE_PREFIX}:`)) continue;
    const value = getItem(storage, key);
    if (value === null) continue;
    let newestAt = 0;
    try {
      const row = JSON.parse(value) as { messages?: Record<string, { updatedAt?: unknown }> };
      for (const entry of Object.values(row?.messages ?? {})) {
        if (typeof entry?.updatedAt === "number" && entry.updatedAt > newestAt) newestAt = entry.updatedAt;
      }
    } catch {
      newestAt = 0;
    }
    keys.push({ bytes: byteLength(value), key, newestAt });
  }
  return keys;
}

/** Drops fully expired conversation records and, if the prefix still exceeds
 *  its global budget, evicts the least recently updated conversations (never
 *  `protectedKey`) until it fits. */
export function enforceChatUiStorageBudget(
  storage: Storage,
  protectedKey: string | null,
  now = Date.now(),
  protectedBytes = 0,
): void {
  const keys = listStoredKeys(storage);
  let total = protectedKey && !keys.some((info) => info.key === protectedKey) ? protectedBytes : 0;
  const survivors: StoredKeyInfo[] = [];
  for (const info of keys) {
    if (info.key === protectedKey) {
      // Count the record as it is about to be written, not as it was.
      total += Math.max(info.bytes, protectedBytes);
      survivors.push(info);
      continue;
    }
    if (now - info.newestAt > CHAT_UI_STORAGE_TTL_MS) {
      removeItem(storage, info.key);
      continue;
    }
    total += info.bytes;
    survivors.push(info);
  }
  if (total <= MAX_TOTAL_CHAT_UI_STORAGE_BYTES) return;
  survivors.sort((left, right) => left.newestAt - right.newestAt);
  for (const info of survivors) {
    if (total <= MAX_TOTAL_CHAT_UI_STORAGE_BYTES) break;
    if (info.key === protectedKey) continue;
    removeItem(storage, info.key);
    total -= info.bytes;
  }
}

export function writeChatUiParts(
  storage: Storage,
  scope: ChatUiStorageScope,
  assistantMessageId: string,
  parts: ChatUiPart[],
  now = Date.now(),
): boolean {
  if (!validMessageId(assistantMessageId) || parts.length > MAX_CHAT_UI_PARTS) return false;
  const validated = parts.map(parseChatUiPart);
  if (validated.some((part) => part === null)) return false;
  const key = chatUiStorageKey(scope);
  const record = readRecord(storage, key) ?? { messages: {}, version: STORAGE_VERSION };
  pruneExpired(record, now);
  record.messages[assistantMessageId] = { parts: validated as ChatUiPart[], updatedAt: now };
  const newest = Object.entries(record.messages)
    .sort((left, right) => right[1].updatedAt - left[1].updatedAt)
    .slice(0, MAX_STORED_MESSAGES);
  record.messages = Object.fromEntries(newest);
  const encoded = serialize(record);
  if (!encoded) return false;
  enforceChatUiStorageBudget(storage, key, now, byteLength(encoded));
  if (setItem(storage, key, encoded)) return true;
  // Quota exceeded: make room by evicting every other conversation, then retry once.
  for (const info of listStoredKeys(storage)) {
    if (info.key !== key) removeItem(storage, info.key);
  }
  return setItem(storage, key, encoded);
}

export function clearChatUiConversation(storage: Storage, scope: ChatUiStorageScope): void {
  removeItem(storage, chatUiStorageKey(scope));
}
