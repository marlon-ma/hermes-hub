import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
const source = (path: string) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("notebook selection stays available and ignores stale read callbacks", async () => {
  const reader = await source("components/profile-notebooks.tsx");
  assert.doesNotMatch(reader, /\|\| loading\) return/);
  assert.match(reader, /request\.current !== controller/);
  assert.match(reader, /initialOpenError/);
  assert.match(reader, /This notebook is empty/);
});

test("message read failures are not represented as empty history", async () => {
  const loader = await source("lib/hermes/agent-messages.ts");
  assert.doesNotMatch(loader, /if \(error \|\| !data\) return \[\]/);
  assert.match(loader, /if \(error\) throw/);
});

test("sharing and setup mutations catch network failures and guard duplicate submissions", async () => {
  for (const path of ["components/agent-sharing-form.tsx", "components/my-saad-setup.tsx"]) {
    const form = await source(path);
    assert.match(form, /if \(mutation\.current\) return/);
    assert.ok((form.match(/catch \{/g) ?? []).length >= 2);
  }
});
