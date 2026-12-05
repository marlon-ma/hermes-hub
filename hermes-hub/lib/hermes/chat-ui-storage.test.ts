import assert from "node:assert/strict";
import test from "node:test";

import {
  CHAT_UI_STORAGE_TTL_MS,
  MAX_TOTAL_CHAT_UI_STORAGE_BYTES,
  chatUiStorageKey,
  clearChatUiConversation,
  readChatUiConversation,
  readChatUiParts,
  writeChatUiParts,
  type ChatUiStorageScope,
} from "./chat-ui-storage.ts";
import type { ChatUiPart } from "./chat-ui-parts.ts";

class MemoryStorage implements Storage {
  #values = new Map<string, string>();
  get length() { return this.#values.size; }
  clear() { this.#values.clear(); }
  getItem(key: string) { return this.#values.get(key) ?? null; }
  key(index: number) { return [...this.#values.keys()][index] ?? null; }
  removeItem(key: string) { this.#values.delete(key); }
  setItem(key: string, value: string) { this.#values.set(key, value); }
}

const scope: ChatUiStorageScope = {
  agentId: "agent-7",
  conversationId: "conversation-9",
  recoveryPrincipal: "org-user-principal",
  workspaceMode: "company",
};

const part: ChatUiPart = {
  id: "42:brain",
  kind: "company-brain-search",
  phase: "ready",
  presentation: "inline",
  query: "refund policy",
  toolCallId: "brain",
  version: 1,
};

test("storage keys isolate principal, workspace, agent, and conversation", () => {
  const key = chatUiStorageKey(scope);
  assert.notEqual(key, chatUiStorageKey({ ...scope, recoveryPrincipal: "other" }));
  assert.notEqual(key, chatUiStorageKey({ ...scope, workspaceMode: "personal" }));
  assert.notEqual(key, chatUiStorageKey({ ...scope, agentId: undefined }));
  assert.notEqual(key, chatUiStorageKey({ ...scope, conversationId: "other" }));
});

test("writes and reads validated parts by durable assistant message id", () => {
  const storage = new MemoryStorage();
  assert.equal(writeChatUiParts(storage, scope, "42", [part], 1_000), true);
  assert.deepEqual(readChatUiParts(storage, scope, "42", 2_000), [part]);
  assert.deepEqual(readChatUiParts(storage, scope, "43", 2_000), []);
});

test("malformed, expired, and cross-version records fail closed and are removed", () => {
  const storage = new MemoryStorage();
  const key = chatUiStorageKey(scope);
  for (const value of [
    "not json",
    JSON.stringify({ version: 2, messages: {} }),
    JSON.stringify({ version: 1, messages: { "42": { updatedAt: 1, parts: [{ nope: true }] } } }),
  ]) {
    storage.setItem(key, value);
    assert.deepEqual(readChatUiParts(storage, scope, "42", 2_000), []);
    assert.equal(storage.getItem(key), null);
  }

  writeChatUiParts(storage, scope, "42", [part], 1_000);
  assert.deepEqual(readChatUiParts(storage, scope, "42", 1_000 + CHAT_UI_STORAGE_TTL_MS + 1), []);
});

test("storage limits messages, parts, and serialized bytes without evicting newer valid entries", () => {
  const storage = new MemoryStorage();
  for (let index = 0; index < 110; index += 1) {
    assert.equal(writeChatUiParts(storage, scope, String(index), [{ ...part, id: `${index}:brain` }], index), true);
  }
  assert.deepEqual(readChatUiParts(storage, scope, "0", 110), []);
  assert.deepEqual(readChatUiParts(storage, scope, "109", 110), [{ ...part, id: "109:brain" }]);

  assert.equal(writeChatUiParts(storage, scope, "oversized", [{
    ...part,
    id: "oversized:brain",
    structuredContent: "x".repeat(140_000),
  }], 200), false);
});

test("clearing a conversation removes only that scoped record", () => {
  const storage = new MemoryStorage();
  const other = { ...scope, conversationId: "other" };
  writeChatUiParts(storage, scope, "42", [part]);
  writeChatUiParts(storage, other, "42", [part]);
  clearChatUiConversation(storage, scope);
  assert.deepEqual(readChatUiParts(storage, scope, "42"), []);
  assert.deepEqual(readChatUiParts(storage, other, "42"), [part]);
});

test("a throwing storage backend is treated as empty, never as an error", () => {
  const broken = new Proxy(new MemoryStorage(), {
    get(target, property) {
      if (property === "getItem" || property === "setItem" || property === "removeItem" || property === "length") {
        throw new DOMException("blocked", "SecurityError");
      }
      return Reflect.get(target, property);
    },
  }) as Storage;
  assert.deepEqual(readChatUiParts(broken, scope, "42"), []);
  assert.deepEqual(readChatUiConversation(broken, scope), {});
  assert.equal(writeChatUiParts(broken, scope, "42", [part]), false);
  assert.doesNotThrow(() => clearChatUiConversation(broken, scope));
});

test("a conversation is read with one parse and returns every replayable message", () => {
  const storage = new MemoryStorage();
  writeChatUiParts(storage, scope, "42", [part], 1_000);
  writeChatUiParts(storage, scope, "43", [{ ...part, id: "43:brain" }], 1_000);
  assert.deepEqual(Object.keys(readChatUiConversation(storage, scope, 2_000)).sort(), ["42", "43"]);
});

test("stale conversations are evicted before the prefix exceeds its global budget", () => {
  const storage = new MemoryStorage();
  const bulky = { ...part, structuredContent: "x".repeat(100_000) };
  const conversations = Math.ceil(MAX_TOTAL_CHAT_UI_STORAGE_BYTES / 100_000) + 3;
  for (let index = 0; index < conversations; index += 1) {
    assert.equal(writeChatUiParts(storage, { ...scope, conversationId: `c-${index}` }, "42", [bulky], index + 1), true);
  }
  let total = 0;
  for (let index = 0; index < storage.length; index += 1) total += storage.getItem(storage.key(index)!)!.length;
  assert.ok(total <= MAX_TOTAL_CHAT_UI_STORAGE_BYTES, `total ${total}`);
  assert.deepEqual(readChatUiParts(storage, { ...scope, conversationId: "c-0" }, "42", conversations), []);
  assert.equal(readChatUiParts(storage, { ...scope, conversationId: `c-${conversations - 1}` }, "42", conversations).length, 1);

  const expiredScope = { ...scope, conversationId: "expired" };
  writeChatUiParts(storage, expiredScope, "42", [part], 1);
  writeChatUiParts(storage, scope, "42", [part], CHAT_UI_STORAGE_TTL_MS + 10);
  assert.equal(storage.getItem(chatUiStorageKey(expiredScope)), null);
});
