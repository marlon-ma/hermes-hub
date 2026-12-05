import assert from "node:assert/strict";
import test from "node:test";

import {
  NOTEBOOKS_UNAVAILABLE, newestNotebook, parseProfileNotebooks, type ProfileNotebooksResult,
} from "./profile-notebooks-payload.ts";

test("parseProfileNotebooks: reads the provider's rows and drops malformed ones", () => {
  const rows = parseProfileNotebooks({
    profile_notebooks: {
      notebooks: [
        { name: "reading-library.md", bytes: 4096, updated_at: "2026-08-11T09:15:00Z", content: "# Library" },
        { name: "open-questions.md", bytes: "not a number", updated_at: 7, content: null },
        { bytes: 12 },
        "nope",
        null,
      ],
    },
  });
  assert.deepEqual(rows, [
    { name: "reading-library.md", bytes: 4096, updatedAt: "2026-08-11T09:15:00Z", content: "# Library" },
    { name: "open-questions.md", bytes: 0, updatedAt: null, content: "" },
  ]);
});

test("parseProfileNotebooks: a payload without notebooks is an empty list, not a crash", () => {
  assert.deepEqual(parseProfileNotebooks(null), []);
  assert.deepEqual(parseProfileNotebooks({}), []);
  assert.deepEqual(parseProfileNotebooks({ profile_notebooks: "x" }), []);
  assert.deepEqual(parseProfileNotebooks({ profile_notebooks: { notebooks: {} } }), []);
});

test("newestNotebook: picks the most recently updated file, undated last", () => {
  const rows = parseProfileNotebooks({
    profile_notebooks: {
      notebooks: [
        { name: "a.md", updated_at: "2026-08-10T17:40:00Z" },
        { name: "undated.md" },
        { name: "b.md", updated_at: "2026-08-11T09:15:00Z" },
      ],
    },
  });
  assert.equal(newestNotebook(rows)?.name, "b.md");
  assert.equal(newestNotebook([]), null);
});

test("ProfileNotebooksResult: failure and emptiness are different shapes", () => {
  const empty: ProfileNotebooksResult = { ok: true, notebooks: [] };
  const failed: ProfileNotebooksResult = { ok: false, reason: NOTEBOOKS_UNAVAILABLE };
  assert.equal(empty.ok, true);
  assert.equal(failed.ok, false);
  assert.match(failed.reason, /try again/);
});
