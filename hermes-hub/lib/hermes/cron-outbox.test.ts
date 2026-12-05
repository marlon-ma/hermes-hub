import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import type { ScheduledOutput } from "./cron-outbox.ts";
import { routineOutputContent } from "./routine-output-content.ts";

const runtime = "5ca1ab1e-0000-4000-8000-000000000658";
const installation = "00000000-0000-4000-8000-000000000001";
const binding = { runtime_id: runtime, installation_id: installation, profile: "default", job_id: "3f884974d129", job_name: "AI research", skill: "researcher" };
const run = { id: "2026-09-09_09-00-00.md", at: null, localTime: "2026-09-09 09:00:00" };
async function fixture(data: unknown = [binding], error: unknown = null, readError = false) {
  const calls: unknown[][] = [];
  const tables: string[] = [];
  const query = { select() { return query; }, eq() { return query; }, then: (resolve: (value: unknown) => unknown) => Promise.resolve(resolve({ data, error })) };
  const source = await readFile(new URL("./cron-outbox.ts", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  const exports: Record<string, unknown> = {};
  const deps: Record<string, unknown> = {
    "server-only": {},
    "node:fs/promises": { readdir: async () => [] }, "node:path": {},
    "@/lib/supabase/server": { createClient: async () => ({ from: (table: string) => { tables.push(table); return query; } }) },
    "@/lib/hermes/routine-output-content": { routineOutputContent },
    "@/lib/hermes/routine-output": { readRoutineOutput: async (...args: unknown[]) => {
      calls.push(args); if (readError) throw new Error("unsafe storage path");
      return { routineId: binding.job_id, runs: [run], selectedRun: { ...run, body: "# Cron Job: AI research\n**Job ID:** 3f884974d129\n## Prompt\n\nprivate instructions\n## Response\n\nActual report", truncated: false }, limit: 20 };
    } },
  };
  new Function("require", "exports", compiled)((name: string) => { assert.ok(name in deps, name); return deps[name]; }, exports);
  return { load: exports.loadScheduledOutput as (identity: object, installation: string) => Promise<ScheduledOutput[] | null>, calls, tables };
}

test("exact installation provenance reads deleted-job artifacts without a live schedule or name match", async () => {
  const app = await fixture();
  const output = await app.load({ userId: "owner", organizationId: "org" }, installation);
  assert.ok(output, "A verified binding must load retained output even without a live job");
  assert.deepEqual(app.calls[0], [runtime, binding.job_id, undefined, "default"]);
  assert.deepEqual(app.tables, ["agent_cron_provenance"]);
  assert.equal(output[0].profile, "default");
  assert.equal(output[0].skill, "researcher");
  assert.equal(output[0].runs[0].executionId, null);
  assert.equal(output[0].runs[0].at, null);
  assert.equal(output[0].runs[0].localTime, run.localTime);
  assert.equal(output[0].runs[0].body, "Actual report");
  assert.doesNotMatch(output[0].runs[0].body, /private instructions/);
});

test("missing authorized binding never reads an output directory", async () => {
  const app = await fixture(null);
  assert.equal(await app.load({ userId: "owner", organizationId: "org" }, installation), null);
  assert.deepEqual(app.calls, []);
});

test("binding and artifact failures remain errors rather than empty history", async () => {
  const broken = await fixture(null, { message: "offline" });
  await assert.rejects(broken.load({ userId: "owner", organizationId: "org" }, installation), /could not be loaded/i);
  const unreadable = await fixture([binding], null, true);
  const failed = await unreadable.load({ userId: "owner", organizationId: "org" }, installation);
  assert.match(failed![0].error ?? "", /could not be read/);
  assert.deepEqual(failed![0].runs, []);
});

test("all exact sources remain distinct when job and artifact IDs collide", async () => {
 const app = await fixture([binding, {...binding, profile:"research", job_name:"Other source"}]);
 const output=await app.load({userId:"owner",organizationId:"org"},installation);
 assert.equal(output?.length,2);assert.deepEqual(app.calls.map(call=>call[3]),["default","research"]);
});
