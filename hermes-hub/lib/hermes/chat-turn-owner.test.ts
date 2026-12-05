import assert from "node:assert/strict";
import test from "node:test";
import { ChatTurnOwner } from "./chat-turn-owner.ts";

test("same-tick turn admission has exactly one owner", () => {
  const owner = new ChatTurnOwner();
  const first = owner.acquire();
  assert.equal(typeof first, "number");
  assert.equal(owner.acquire(), null);
  assert.equal(owner.acquire(), null);
  assert.equal(owner.owns(first!), true);
});

test("a stale finally cannot release a newer turn", () => {
  const owner = new ChatTurnOwner();
  const first = owner.acquire()!;
  assert.equal(owner.release(first), true);
  const second = owner.acquire()!;
  assert.notEqual(second, first);
  assert.equal(owner.release(first), false);
  assert.equal(owner.owns(second), true);
  assert.equal(owner.release(second), true);
  assert.equal(owner.acquire() !== null, true);
});
