import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const runtimeId = "11111111-1111-4111-8111-111111111111";
async function fixture(echo = "research") {
  const source = await readFile(new URL("./worker-bridge.ts", import.meta.url), "utf8");
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
  const urls: URL[] = [];
  const dependencies: Record<string, unknown> = {
    "server-only": {},
    "@/lib/hermes/kanban": { getTaskRuntimes: async () => [{ runtimeId }] },
  };
  new Function("require", "exports", "process", "fetch", js)(
    (name: string) => { assert.ok(name in dependencies, name); return dependencies[name]; }, exports,
    { env: { HERMES_HUB_BRIDGE_TOKEN: "test" } },
    async (url: URL | string) => {
      urls.push(new URL(url));
      return Response.json({ board: echo, syncedAt: "2026-09-09T00:00:00Z", tasks: [{ id: "same", runtimeId, board: echo, status: "review" }], version: 7 });
    },
  );
  return { exports, urls };
}

test("board reads preserve explicit scope and actual snapshot time", async () => {
  const app = await fixture();
  const result = await app.exports.getWorkerBoard({}, "research") as { tasks: { board: string }[]; syncedAt: string; versions: Record<string, number> };
  assert.equal(app.urls[0].searchParams.get("board"), "research");
  assert.equal(result.tasks[0].board, "research");
  assert.equal(result.syncedAt, "2026-09-09T00:00:00Z");
  assert.equal(result.versions[`${runtimeId}:research`], 7);
});

test("a mismatched board response never becomes another board's tasks", async () => {
  const app = await fixture("default");
  const result = await app.exports.getWorkerBoard({}, "research") as { available: boolean; tasks: unknown[] };
  assert.equal(result.available, false);
  assert.deepEqual(result.tasks, []);
});
