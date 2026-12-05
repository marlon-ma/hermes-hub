import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
const source = (path: string) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("chat history and new-chat controls remain available during a reply", async () => {
  const [hub, history, agentSession] = await Promise.all([
    source("components/chat-hub.tsx"), source("components/agent-chat-history.tsx"), source("components/use-agent-chat-session.ts"),
  ]);
  assert.doesNotMatch(hub, /disabled=\{isRunning(?: \|\| isLoadingHistory)?\}/);
  assert.doesNotMatch(history, /disabled=\{disabled\}/);
  assert.doesNotMatch(agentSession, /if \(isRunning \|\| isLoading/);
  assert.match(hub, /navigation\.isCurrent\(selection\)/);
  assert.match(agentSession, /navigation\.isCurrent\(selection\)/);
});

test("delayed run callbacks carry their original conversation identity", async () => {
  const composer = await source("components/hermes-composer.tsx");
  assert.doesNotMatch(composer, /onRunningChange\?\.\((?:true|false)\)/);
  assert.match(composer, /onRunningChange\?\.\(true, conversationId, runObserverId\)/);
  assert.match(composer, /onRunningChange\?\.\(false, conversationId, runObserverId\)/);
  assert.match(composer, /onAssistantTurnEnd\?\.\(conversationId\)/);
});

test("switching conversations flushes the last keystrokes before cancelling the debounce", async () => {
  const composer = await source("components/hermes-composer.tsx");
  assert.match(composer, /draftSave\.flush\(\)/);
});

test("unmount releases only the observer that still owns recovery", async () => {
  const composer = await source("components/hermes-composer.tsx");
  assert.ok(composer.includes("const observingRecovery = turnOwner.owns(ownerToken)"));
  assert.ok(composer.includes("if (observingRecovery) onRunningChange?.(false, conversationId, runObserverId)"));
});

test("agent deep links still load when initial and selected conversation ids match", async () => {
  const hub = await source("components/chat-hub.tsx");
  assert.ok(hub.includes("id === navigation.currentId && id === selectedConversation"));
});

test("workspace navigation owns Escape before chat can request Stop", async () => {
  const [shell, hub] = await Promise.all([source("components/app-shell.tsx"), source("components/chat-hub.tsx")]);
  assert.ok(shell.includes('document.addEventListener("keydown", handleKey, true)'));
  assert.ok(shell.includes('document.removeEventListener("keydown", handleKey, true)'));
  assert.ok(/if \(event\.key === "Escape"\) \{\s*event\.preventDefault\(\);\s*event\.stopPropagation\(\);\s*setSidebarOpen\(false\);\s*return;/.test(shell));
  const shortcutHandler = hub.slice(hub.indexOf("function onKeyDown(event: KeyboardEvent)"));
  assert.ok(shortcutHandler.indexOf("if (event.defaultPrevented) return;") < shortcutHandler.indexOf("composerApiRef.current?.stop()"));
});

test("same-route identity changes remount private editable state", async () => {
  const [settings, support] = await Promise.all([source("app/(hub)/settings/page.tsx"), source("app/(hub)/support/page.tsx")]);
  assert.ok(settings.includes("<PersonaSettingsCard key={chatRecoveryPrincipal(identity)}"));
  assert.ok(support.includes("<SupportConsole key={chatRecoveryPrincipal(identity)}"));
});
