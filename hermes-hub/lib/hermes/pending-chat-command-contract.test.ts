import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const composerUrl = new URL("../../components/hermes-composer.tsx", import.meta.url);

test("the exact command envelope is durable before POST and is the POST body", async () => {
  const composer = await readFile(composerUrl, "utf8");
  const runTurn = composer.indexOf("async function runTurn(");
  const durableWrite = composer.indexOf("await persistPendingChatCommand(command)", runTurn);
  const post = composer.indexOf('fetch("/api/hermes/chat"', runTurn);
  assert.ok(runTurn >= 0 && durableWrite > runTurn && post > durableWrite);
  assert.match(composer.slice(post, post + 300), /body: JSON\.stringify\(payload\)/);
  assert.match(composer, /This command was not sent because its durable recovery copy could not be saved/);
});

test("admission retry loads the same-id envelope instead of rebuilding from transcript state", async () => {
  const composer = await readFile(composerUrl, "utf8");
  const start = composer.indexOf("async function retryAdmission(");
  const end = composer.indexOf("async function acknowledgeUnavailable", start);
  const retry = composer.slice(start, end);
  assert.match(retry, /readPendingChatCommand\(message\.commandId, recoveryPrincipal\)/);
  assert.match(retry, /runTurn\(\{ \.\.\.pendingCommand, assistantMessageId: message\.id \}, ownerToken\)/);
  assert.doesNotMatch(retry, /question\.content|question\.attachments|crypto\.randomUUID/);
});

test("reload can recover by durable scope without a localStorage hint", async () => {
  const composer = await readFile(composerUrl, "utf8");
  assert.match(composer, /readPendingChatCommandForScope\(scopeKey\)/);
  assert.match(composer, /attachments: pendingCommand\.userMessage\.attachments/);
  assert.match(composer, /goalMode: pendingCommand\.payload\.goalMode/);
  assert.match(composer, /pendingCommand\.payload\.provider/);
  assert.match(composer, /pendingChatCommandScopeKey\(\{[\s\S]*recoveryPrincipal/);
});

test("all command control requests carry the server-derived recovery principal", async () => {
  const composer = await readFile(composerUrl, "utf8");
  assert.match(composer, /principal: input\.recoveryPrincipal/);
  assert.match(composer, /responseState === "identity_changed"[\s\S]*window\.location\.reload\(\)/);
  assert.match(composer, /onAuthStateChange/);
  assert.match(composer, /visibilitychange/);
});

test("terminal and reviewed commands retire the IndexedDB envelope", async () => {
  const composer = await readFile(composerUrl, "utf8");
  assert.match(composer, /function removeDurableCommand[\s\S]*deletePendingChatCommand\(commandId\)/);
  assert.match(composer, /if \(!preserveCommand\) \{[\s\S]*removeDurableCommand\(commandStorageKey, commandId\)/);
  assert.match(composer, /acknowledgeUncertain[\s\S]*removeDurableCommand\(commandStorageKey, message\.commandId\)/);
  assert.match(composer, /acknowledgeUnavailable[\s\S]*deletePendingChatCommand\(message\.commandId\)/);
});
