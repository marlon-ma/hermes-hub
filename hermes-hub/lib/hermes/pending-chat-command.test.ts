import assert from "node:assert/strict";
import test from "node:test";
import { IDBFactory } from "fake-indexeddb";

import {
  clearLegacyUnscopedChatStorage,
  clearPendingChatCommands,
  createPendingChatCommand,
  deletePendingChatCommand,
  parsePendingChatCommand,
  pendingChatCommandScopeKey,
  persistPendingChatCommand,
  readPendingChatCommand,
  readPendingChatCommandForScope,
} from "./pending-chat-command.ts";

const RECOVERY_PRINCIPAL = "principal-organization-a-user-a";

test("pending command keeps the exact retry payload and full UI attachments", () => {
  const attachment = {
    dataUrl: "data:image/png;base64,AA==",
    id: "attachment-1",
    kind: "image" as const,
    mimeType: "image/png",
    name: "diagram.png",
    size: 2,
  };
  const command = createPendingChatCommand({
    agentId: "agent-7",
    assistantMessageId: "assistant-1",
    attachments: [attachment],
    commandId: "command-1",
    conversationId: "conversation-1",
    createdAt: 123,
    goalMode: true,
    message: "Review this",
    model: { id: "model-1", provider: "provider-1" },
    recoveryPrincipal: RECOVERY_PRINCIPAL,
    title: "Architecture",
    userMessageId: "user-1",
    workspaceMode: "company",
  });

  assert.deepEqual(command.payload, {
    agentId: "agent-7",
    attachments: [{ dataUrl: attachment.dataUrl, mimeType: attachment.mimeType, name: attachment.name }],
    commandId: "command-1",
    conversationId: "conversation-1",
    goalMode: true,
    message: "Review this",
    model: "model-1",
    provider: "provider-1",
    recoveryPrincipal: RECOVERY_PRINCIPAL,
    title: "Architecture",
    workspaceMode: "company",
  });
  assert.deepEqual(command.userMessage.attachments, [attachment]);
  assert.equal(parsePendingChatCommand(structuredClone(command))?.commandId, "command-1");
});

test("scope includes recovery principal, workspace, agent target, and conversation", () => {
  assert.equal(
    pendingChatCommandScopeKey({
      agentId: "agent-7",
      conversationId: "conversation-1",
      recoveryPrincipal: RECOVERY_PRINCIPAL,
      workspaceMode: "personal",
    }),
    `${RECOVERY_PRINCIPAL}:personal:agent-7:conversation-1`,
  );
  assert.equal(
    pendingChatCommandScopeKey({
      conversationId: "conversation-1",
      recoveryPrincipal: RECOVERY_PRINCIPAL,
      workspaceMode: "company",
    }),
    `${RECOVERY_PRINCIPAL}:company:workspace:conversation-1`,
  );
});

test("parser rejects mismatched identity and scope", () => {
  const command = createPendingChatCommand({
    assistantMessageId: "assistant-1",
    attachments: [],
    commandId: "command-1",
    conversationId: "conversation-1",
    createdAt: 123,
    goalMode: false,
    message: "Hello",
    model: null,
    recoveryPrincipal: RECOVERY_PRINCIPAL,
    userMessageId: "user-1",
    workspaceMode: "company",
  });
  assert.equal(parsePendingChatCommand({ ...command, scopeKey: "personal:workspace:conversation-1" }), null);
  assert.equal(parsePendingChatCommand({ ...command, recoveryPrincipal: "principal-b" }), null);
  assert.equal(parsePendingChatCommand({ ...command, version: 1 }), null);
  assert.equal(parsePendingChatCommand({ ...command, payload: { ...command.payload, commandId: "other" } }), null);
});

test("IndexedDB helpers fail closed when storage is unavailable", async () => {
  const command = createPendingChatCommand({
    assistantMessageId: "assistant-1",
    attachments: [],
    commandId: "command-1",
    conversationId: "conversation-1",
    goalMode: false,
    message: "Hello",
    model: null,
    recoveryPrincipal: RECOVERY_PRINCIPAL,
    userMessageId: "user-1",
    workspaceMode: "company",
  });
  assert.equal(await persistPendingChatCommand(command, undefined), false);
  assert.equal(await readPendingChatCommand(command.commandId, RECOVERY_PRINCIPAL, undefined), null);
  assert.equal(await readPendingChatCommandForScope(command.scopeKey, undefined), null);
  assert.equal(await deletePendingChatCommand(command.commandId, undefined), false);
  assert.equal(await clearPendingChatCommands(undefined), false);
});

test("IndexedDB recovery never crosses an organization-user principal", async () => {
  const factory = new IDBFactory();
  const command = createPendingChatCommand({
    assistantMessageId: "assistant-private",
    attachments: [{
      dataUrl: "data:image/png;base64,cHJpdmF0ZQ==",
      id: "private-image",
      kind: "image",
      mimeType: "image/png",
      name: "private.png",
      size: 7,
    }],
    commandId: "command-private",
    conversationId: "shared-conversation-name",
    goalMode: false,
    message: "Private prompt from organization A",
    model: null,
    recoveryPrincipal: RECOVERY_PRINCIPAL,
    userMessageId: "user-private",
    workspaceMode: "company",
  });
  assert.equal(await persistPendingChatCommand(command, factory), true);
  assert.equal(
    (await readPendingChatCommand(command.commandId, RECOVERY_PRINCIPAL, factory))?.userMessage.content,
    "Private prompt from organization A",
  );
  assert.equal(await readPendingChatCommand(command.commandId, "principal-organization-b-user-b", factory), null);
  assert.equal(await readPendingChatCommandForScope(pendingChatCommandScopeKey({
    conversationId: "shared-conversation-name",
    recoveryPrincipal: "principal-organization-b-user-b",
    workspaceMode: "company",
  }), factory), null);
  assert.equal(await clearPendingChatCommands(factory), true);
});

test("version 2 upgrade destroys ownerless version 1 prompt and image data", async () => {
  const factory = new IDBFactory();
  const legacyDatabase = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open("hermes-chat-commands", 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("pending", { keyPath: "commandId" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise<void>((resolve, reject) => {
    const transaction = legacyDatabase.transaction("pending", "readwrite");
    transaction.objectStore("pending").put({
      commandId: "legacy-command",
      image: "data:image/png;base64,cHJpdmF0ZQ==",
      message: "ownerless private prompt",
      version: 1,
    });
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
    transaction.onerror = () => reject(transaction.error);
  });
  legacyDatabase.close();

  assert.equal(await readPendingChatCommand("legacy-command", RECOVERY_PRINCIPAL, factory), null);
  const upgradedDatabase = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open("hermes-chat-commands", 2);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const count = await new Promise<number>((resolve, reject) => {
    const request = upgradedDatabase.transaction("pending", "readonly").objectStore("pending").count();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  upgradedDatabase.close();
  assert.equal(count, 0);
});

test("legacy unscoped localStorage records are removed without touching principal-scoped data", () => {
  const values = new Map<string, string>([
    ["hermes-active-command:company:conversation-1", "command-private"],
    ["hermes-chat-model:personal:conversation-2", "model-private"],
    ["hermes-draft-order", "[]"],
    ["hermes-draft:company:conversation-1", "ownerless prompt"],
    ["hermes-goal-mode:company", "true"],
    ["hermes-seen-personal", "{}"],
    ["hermes-speak:company:conversation-1", "true"],
    [`hermes-draft:${RECOVERY_PRINCIPAL}:company:conversation-1`, "owned prompt"],
    [`hermes-draft-order:${RECOVERY_PRINCIPAL}`, "[]"],
    [`hermes-seen-${RECOVERY_PRINCIPAL}:company`, "{}"],
  ]);
  const storage = {
    get length() { return values.size; },
    key(index: number) { return [...values.keys()][index] ?? null; },
    removeItem(key: string) { values.delete(key); },
  };

  assert.equal(clearLegacyUnscopedChatStorage(storage), 7);
  assert.deepEqual([...values.keys()].sort(), [
    `hermes-draft-order:${RECOVERY_PRINCIPAL}`,
    `hermes-draft:${RECOVERY_PRINCIPAL}:company:conversation-1`,
    `hermes-seen-${RECOVERY_PRINCIPAL}:company`,
  ].sort());
});
