import assert from "node:assert/strict";
import test from "node:test";
import { selectDirectoryEntries } from "./agent-directory-view.ts";

const entries = [
  { id: "a", name: "Research", description: "Industry briefs", owner: "You", status: "ready", attention: false },
  { id: "b", name: "Writer", description: "Product updates", owner: "Stack", status: "working", attention: false },
  { id: "c", name: "Assistant", description: "Follow ups", owner: "You", status: "needs_auth", attention: false },
];
test("directory search and work filters combine without dropping attention items", () => {
  assert.deepEqual(selectDirectoryEntries(entries, " STACK ", "all").map((item) => item.id), ["b"]);
  assert.deepEqual(selectDirectoryEntries(entries, "", "working").map((item) => item.id), ["b"]);
  assert.deepEqual(selectDirectoryEntries(entries, "", "attention").map((item) => item.id), ["c"]);
  assert.deepEqual(selectDirectoryEntries(entries, "missing", "all"), []);
});

test("directory search matches all words across name, purpose and owner", () => {
  assert.deepEqual(selectDirectoryEntries(entries, "you industry", "all").map((item) => item.id), ["a"]);
  assert.deepEqual(selectDirectoryEntries(entries, "  product   Stack  ", "all").map((item) => item.id), ["b"]);
});

test("directory ordering is explicit, stable and leaves the source unchanged", () => {
  const original = entries.map((item) => item.id);
  assert.deepEqual(selectDirectoryEntries(entries, "", "all", "name").map((item) => item.id), ["c", "a", "b"]);
  assert.deepEqual(selectDirectoryEntries(entries, "", "all", "attention").map((item) => item.id), ["c", "a", "b"]);
  assert.deepEqual(selectDirectoryEntries(entries, "", "all", "working").map((item) => item.id), ["b", "a", "c"]);
  assert.deepEqual(entries.map((item) => item.id), original);
  assert.deepEqual(selectDirectoryEntries(entries, "", "working", "name").map((item) => item.id), ["b"]);
});
