import assert from "node:assert/strict";
import test from "node:test";
import { ChatNavigation } from "./chat-navigation.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

test("the last selected chat wins even when history resolves in reverse order", async () => {
  const navigation = new ChatNavigation<string[]>("first");
  const first = deferred<string[]>();
  const second = deferred<string[]>();
  const firstSelection = navigation.select("first");
  const firstLoad = navigation.load("first", () => first.promise);
  const secondSelection = navigation.select("second");
  const secondLoad = navigation.load("second", () => second.promise);
  second.resolve(["second reply"]);
  assert.deepEqual(await secondLoad, ["second reply"]);
  first.resolve(["first reply"]);
  await firstLoad;
  assert.equal(navigation.isCurrent(firstSelection), false);
  assert.equal(navigation.isCurrent(secondSelection), true);
  assert.equal(navigation.currentId, "second");
});

test("new chat invalidates pending history even when returning to the same id", () => {
  const navigation = new ChatNavigation<string[]>("first");
  const olderSelection = navigation.select("first");
  navigation.select("new");
  navigation.select("first");
  assert.equal(navigation.isCurrent(olderSelection), false);
});

test("hover prefetch and click share one history request", async () => {
  const navigation = new ChatNavigation<string[]>("first");
  const pending = deferred<string[]>();
  let calls = 0;
  const fetchHistory = () => { calls += 1; return pending.promise; };
  const hovered = navigation.load("second", fetchHistory);
  const clicked = navigation.load("second", fetchHistory);
  pending.resolve(["saved reply"]);
  assert.deepEqual(await hovered, ["saved reply"]);
  assert.deepEqual(await clicked, ["saved reply"]);
  assert.equal(calls, 1);
  assert.deepEqual(navigation.peek("second"), ["saved reply"]);
});

test("an old history request cannot replace a message sent while it was loading", async () => {
  const navigation = new ChatNavigation<string[]>("first");
  const pending = deferred<string[]>();
  const loading = navigation.load("first", () => pending.promise);
  navigation.record("first", ["saved reply", "new question"]);
  pending.resolve(["saved reply"]);
  assert.deepEqual(await loading, ["saved reply", "new question"]);
  assert.deepEqual(navigation.peek("first"), ["saved reply", "new question"]);
});

test("a deleted or completed background chat cannot be resurrected by prefetch", async () => {
  const navigation = new ChatNavigation<string[]>("first");
  const pending = deferred<string[]>();
  const loading = navigation.load("first", () => pending.promise);
  navigation.invalidate("first");
  pending.resolve(["old reply"]);
  await loading;
  assert.equal(navigation.peek("first"), undefined);
});

test("a finishing old stream cannot clear a newer observer of the same run", () => {
  const navigation = new ChatNavigation<string[]>("first");
  assert.equal(navigation.setRunning("first", "stream", true), true);
  assert.equal(navigation.setRunning("first", "recovery", true), true);
  assert.equal(navigation.setRunning("first", "stream", false), true);
  assert.equal(navigation.setRunning("first", "recovery", false), false);
});

test("detaching a restored observer releases its local Working badge", () => {
  const navigation = new ChatNavigation<string[]>("first");
  navigation.setRunning("first", "recovery", true);
  navigation.select("second");
  assert.equal(navigation.setRunning("first", "recovery", false), false);
});
