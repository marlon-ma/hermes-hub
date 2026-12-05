import assert from "node:assert/strict";
import test from "node:test";
import { memoryListWindow } from "./memory-list-window.ts";

const entries = Array.from({ length: 174 }, (_, index) => ({ id: String(index) }));

test("a large memory library reveals bounded batches without dropping or duplicating entries", () => {
  let page = memoryListWindow(entries, ["", "", false], { key: "", count: 24 });
  assert.equal(page.entries.length, 24);
  assert.equal(page.total, 174);
  assert.equal(page.hasMore, true);
  page = memoryListWindow(entries, ["", "", false], page.next);
  assert.equal(page.entries.length, 48);
  for (let index = 0; index < 8; index++) page = memoryListWindow(entries, ["", "", false], page.next);
  assert.deepEqual(page.entries, entries);
  assert.equal(page.hasMore, false);
});

test("changing query, kind, or hidden status resets the visible batch while unchanged filters retain it", () => {
  const filters = ["context", "fact", false] as const;
  const first = memoryListWindow(entries, filters, { key: "", count: 24 });
  const expanded = memoryListWindow(entries, filters, first.next);
  assert.equal(expanded.entries.length, 48);
  assert.equal(memoryListWindow(entries, filters, expanded.next).entries.length, 72);
  for (const changed of [["different", "fact", false], ["context", "project", false], ["context", "fact", true]] as const) {
    assert.equal(memoryListWindow(entries, changed, expanded.next).entries.length, 24);
  }
});

test("filter identities cannot collide when queries contain separators and empty sets have no extra page", () => {
  const initial = memoryListWindow(entries, ["a:b", "c", false], { key: "", count: 24 });
  assert.equal(memoryListWindow(entries, ["a", "b:c", false], initial.next).entries.length, 24);
  assert.deepEqual(memoryListWindow([], ["", "", false], initial.next).entries, []);
  assert.equal(memoryListWindow([], ["", "", false], initial.next).hasMore, false);
});
