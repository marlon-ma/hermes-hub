import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const runtimeId = "00000000-0000-4000-8000-0000000000a1";
const identity = { userId: "owner", organizationId: "org" };
const routine = { id: "digest", name: "Fintech Pulse", enabled: true, scheduleKind: "cron", scheduleDisplay: "0 9 * * *", nextRunAt: null, lastRunAt: null, lastRunOk: null, deliveryTarget: "slack" };

async function fixture(options: { retained?: boolean; historyError?: boolean; owner?: boolean; company?: boolean; operator?: boolean; accessible?: boolean; capability?: boolean; confirm?: boolean; offline?: boolean; accessError?: boolean; malformed?: boolean; missingRoutine?: boolean; description?: string; descriptionReadError?: boolean; descriptionWriteError?: string; confirmDescription?: boolean } = {}) {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  let enabled = true;
  let description = options.description ?? "Team research summary";
  const rpcRequests: Array<{ name: string; input: Record<string, unknown> }> = [];
  const outputRequests: unknown[][] = [];
  const filters: Array<[string, string, unknown]> = [];
  let table = "";
  const query = { select() { return query; }, eq(field: string, value: unknown) { filters.push([table, field, value]); return query; }, maybeSingle: async () => ({ data: table === "runtime_cron_sources" ? (options.retained ? {runtime_id:runtimeId,profile:"default",job_id:"digest"} : null) : options.owner === false ? null : { id: runtimeId }, error: table === "runtime_cron_sources" && options.historyError ? {message:"offline"} : null }), then(resolve: (value: unknown) => unknown) { return Promise.resolve({ data: options.accessible === false ? [] : [{ runtime_id: runtimeId, workspace_mode: options.company ? "company" : "personal", display_name: "My Saad" }], error: options.accessError ? { message: "offline" } : null }).then(resolve); } };
  const dependencies: Record<string, unknown> = {
    "server-only": {},
    "@/lib/hermes/routine-output": { readRoutineOutput: async (...args: unknown[]) => { outputRequests.push(args); return { routineId: args[1], runs: [], selectedRun: null, limit: 20 }; } },
    "@/lib/hermes/company-brain-access": { canManageCompanyBrain: async () => options.operator === true },
    "@/lib/supabase/server": { createClient: async () => ({
      from: (name: string) => { table = name; return query; },
      rpc: async (name: string, input: Record<string, unknown>) => {
        if (name === "list_runtime_routine_profiles") return { data: [{ profile: "default", installation_id: null, agent_definition_id: null, display_name: "Default", can_control: true }], error: null };
        rpcRequests.push({ name, input });
        if (name === "list_runtime_routines") return { data: [{ routine_id: "digest", name: routine.name, description }], error: options.descriptionReadError ? { code: "XX000" } : null };
        assert.equal(name, "set_runtime_routine_description");
        if (options.descriptionWriteError) return { data: null, error: { code: options.descriptionWriteError, message: "Private database failure detail" } };
        if (options.confirmDescription !== false) description = String(input.target_description);
        return { data: { routine_id: "digest", name: routine.name, description }, error: null };
      },
    }) },
  };
  const source = await readFile(new URL("./runtime-routines.ts", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const methods: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
  const fetcher = async (url: string | URL, init?: RequestInit) => {
    requests.push({ url: String(url), init });
    if (options.offline) return Response.json({ error: "offline" }, { status: 503 });
    if (init?.method === "POST") {
      assert.deepEqual(JSON.parse(String(init.body)), { runtime_id: runtimeId, profile: "default", routine_id: "digest", op: "patch", enabled: false });
      if (options.confirm !== false) enabled = false;
      return Response.json({ ok: true, routine: { ...routine, enabled: false } });
    }
    return Response.json({ routines: options.missingRoutine ? [] : options.malformed ? [{ id: "digest", enabled: "true" }] : [{ ...routine, enabled }], ops: { patch: options.capability === false ? [] : ["enabled"] } });
  };
  new Function("require", "exports", "fetch", "process", compiled)((name: string) => {
    assert.ok(name in dependencies, `Unexpected dependency ${name}`);
    return dependencies[name];
  }, methods, fetcher, { env: { HERMES_HUB_BRIDGE_TOKEN: "test", HERMES_WORKER_BRIDGE_URL: "http://bridge" } });
  return { methods, requests, filters, outputRequests, rpcRequests };
}

test("schedule catalog distinguishes unavailable scheduler from an empty schedule", async () => {
  const app = await fixture({ offline: true });
  const catalog = await app.methods.getRuntimeRoutines(identity) as { runtimes: Array<{ available: boolean; routines: unknown[] }> };
  assert.equal(catalog.runtimes[0].available, false);
  assert.deepEqual(catalog.runtimes[0].routines, []);
});

test("failed workspace access and malformed scheduler rows cannot appear as a healthy empty catalog", async () => {
  const access = await fixture({ accessError: true });
  await assert.rejects(access.methods.getRuntimeRoutines(identity), /access could not be checked/i);
  assert.equal(access.requests.length, 0);
  const invalid = await fixture({ malformed: true });
  const catalog = await invalid.methods.getRuntimeRoutines(identity) as { runtimes: Array<{ available: boolean; canToggle: boolean }> };
  assert.equal(catalog.runtimes[0].available, false);
  assert.equal(catalog.runtimes[0].canToggle, false);
});

test("schedule mutations require accessible runtime and personal ownership or company operator grant", async () => {
  for (const options of [{ accessible: false }, { owner: false }, { company: true, operator: false }]) {
    const app = await fixture(options);
    await assert.rejects(app.methods.setRuntimeRoutineEnabled(identity, { runtimeId, routineId: "digest", enabled: false }), /authorized|permission/i);
    assert.equal(app.requests.filter((request) => request.init?.method === "POST").length, 0);
  }
});

test("schedule mutations reject unsupported capability and invalid identifiers before writing", async () => {
  const app = await fixture({ capability: false });
  await assert.rejects(app.methods.setRuntimeRoutineEnabled(identity, { runtimeId, routineId: "digest", enabled: false }), /support/i);
  for (const bad of [{ runtimeId: "bad", routineId: "digest", enabled: false }, { runtimeId, routineId: "-bad", enabled: false }, { runtimeId, routineId: "digest", enabled: "false" }]) {
    await assert.rejects(app.methods.setRuntimeRoutineEnabled(identity, bad), /invalid/i);
  }
  assert.equal(app.requests.filter((request) => request.init?.method === "POST").length, 0);
});

test("pause is confirmed with the scheduler after writing and cannot trust an optimistic echo", async () => {
  const app = await fixture();
  const result = await app.methods.setRuntimeRoutineEnabled(identity, { runtimeId, routineId: "digest", enabled: false }) as { enabled: boolean };
  assert.equal(result.enabled, false);
  assert.deepEqual(app.requests.map((request) => request.init?.method ?? "GET"), ["GET", "POST", "GET"]);
  const stale = await fixture({ confirm: false });
  await assert.rejects(stale.methods.setRuntimeRoutineEnabled(identity, { runtimeId, routineId: "digest", enabled: false }), /confirm/i);
});


test("routine access queries bind the workspace and personal owner, while company operators can pause", async () => {
  const app = await fixture();
  await app.methods.setRuntimeRoutineEnabled(identity, { runtimeId, routineId: "digest", enabled: false });
  assert.ok(app.filters.some(([table, field, value]) => table === "runtime_workspace_access" && field === "organization_id" && value === identity.organizationId));
  assert.ok(app.filters.some(([table, field, value]) => table === "runtime_instances" && field === "organization_id" && value === identity.organizationId));
  assert.ok(app.filters.some(([table, field, value]) => table === "runtime_instances" && field === "user_id" && value === identity.userId));
  assert.ok(app.filters.some(([table, field, value]) => table === "runtime_instances" && field === "id" && value === runtimeId));
  const company = await fixture({ company: true, operator: true });
  const result = await company.methods.setRuntimeRoutineEnabled(identity, { runtimeId, routineId: "digest", enabled: false }) as { enabled: boolean };
  assert.equal(result.enabled, false);
});


test("scheduled output authorizes the exact runtime and scheduler ID before touching private files", async () => {
  for (const options of [{ accessible: false }, { owner: false }, { company: true, operator: false }, { accessError: true }]) {
    const app = await fixture(options);
    await assert.rejects(app.methods.getRuntimeRoutineOutput(identity, { runtimeId, routineId: "digest" }));
    assert.equal(app.outputRequests.length, 0);
  }
  const app = await fixture();
  await assert.rejects(app.methods.getRuntimeRoutineOutput(identity, { runtimeId, routineId: "different-schedule" }), /no longer available/i);
  assert.equal(app.outputRequests.length, 0);
  await app.methods.getRuntimeRoutineOutput(identity, { runtimeId, routineId: "digest", runId: "2026-09-07_09-00-00.md" });
  assert.deepEqual(app.outputRequests, [[runtimeId, "digest", "2026-09-07_09-00-00.md", "default"]]);
  assert.ok(app.filters.some(([table, field, value]) => table === "runtime_instances" && field === "user_id" && value === identity.userId));
});

test("scheduled output rejects malformed runtime, schedule and run before any read", async () => {
  const app = await fixture();
  for (const input of [{ runtimeId: "../outside", routineId: "digest" }, { runtimeId, routineId: "../outside" }, { runtimeId, routineId: "digest", runId: "../../secret" }]) {
    await assert.rejects(app.methods.getRuntimeRoutineOutput(identity, input), /invalid/i);
  }
  assert.equal(app.requests.length, 0);
  assert.equal(app.outputRequests.length, 0);
});

test("catalog merges owner-authored descriptions without depending on scheduler edit capabilities", async () => {
  const app = await fixture({ capability: false, description: "Daily industry research" });
  const catalog = await app.methods.getRuntimeRoutines(identity) as { runtimes: Array<{ canEditDescription: boolean; routines: Array<{ description: string }> }> };
  assert.equal(catalog.runtimes[0].canEditDescription, true);
  assert.equal(catalog.runtimes[0].routines[0].description, "Daily industry research");
  assert.deepEqual(app.rpcRequests, [{ name: "list_runtime_routines", input: { target_runtime_id: runtimeId } }]);
  const viewer = await fixture({ owner: false });
  const readOnly = await viewer.methods.getRuntimeRoutines(identity) as { runtimes: Array<{ canEditDescription: boolean }> };
  assert.equal(readOnly.runtimes[0].canEditDescription, false);
  assert.equal(viewer.rpcRequests.length, 1);
});

test("company viewers retain the shared description without receiving edit capability", async () => {
  const app = await fixture({ company: true, operator: false, description: "Shared company briefing" });
  const catalog = await app.methods.getRuntimeRoutines(identity) as { runtimes: Array<{ canEditDescription: boolean; routines: Array<{ description: string }> }> };
  assert.equal(catalog.runtimes[0].canEditDescription, false);
  assert.equal(catalog.runtimes[0].routines[0].description, "Shared company briefing");
  assert.deepEqual(app.rpcRequests, [{ name: "list_runtime_routines", input: { target_runtime_id: runtimeId } }]);
});

test("description edits write only persisted metadata and support clearing", async () => {
  const app = await fixture({ capability: false });
  assert.equal(typeof app.methods.setRuntimeRoutineDescription, "function");
  for (const description of ["A clearer explanation", ""]) {
    const saved = await app.methods.setRuntimeRoutineDescription(identity, { runtimeId, routineId: "digest", description }) as { description: string; scheduleDisplay: string };
    assert.equal(saved.description, description);
    assert.equal(saved.scheduleDisplay, routine.scheduleDisplay);
  }
  assert.deepEqual(app.rpcRequests, ["A clearer explanation", ""].map((description) => ({ name: "set_runtime_routine_description", input: { target_runtime_id: runtimeId, target_routine_id: "digest", target_description: description } })));
  assert.equal(app.requests.filter((request) => request.init?.method === "POST").length, 0);
});

test("description edits reject unauthorized, invalid, missing, or unavailable routines before metadata writes", async () => {
  for (const options of [{ accessible: false }, { owner: false }, { company: true, operator: false }, { offline: true }, { missingRoutine: true }]) {
    const app = await fixture(options);
    assert.equal(typeof app.methods.setRuntimeRoutineDescription, "function");
    await assert.rejects(app.methods.setRuntimeRoutineDescription(identity, { runtimeId, routineId: "digest", description: "Rejected" }));
    assert.equal(app.rpcRequests.length, 0);
  }
  const app = await fixture();
  for (const input of [{ runtimeId: "bad", routineId: "digest", description: "x" }, { runtimeId, routineId: "../bad", description: "x" }, { runtimeId, routineId: "digest", description: null }, { runtimeId, routineId: "digest", description: "x".repeat(601) }]) {
    await assert.rejects(app.methods.setRuntimeRoutineDescription(identity, input), /invalid|600/i);
  }
  assert.equal(app.rpcRequests.length, 0);
  assert.equal(app.requests.length, 0);
});

test("description errors are safe and an unconfirmed write is not reported as saved", async () => {
  for (const [code, status] of [["42501", 403], ["P0002", 404], ["XX000", 502]] as const) {
    const app = await fixture({ descriptionWriteError: code });
    assert.equal(typeof app.methods.setRuntimeRoutineDescription, "function");
    await assert.rejects(app.methods.setRuntimeRoutineDescription(identity, { runtimeId, routineId: "digest", description: "x" }), (error: unknown) => {
      assert.equal((error as { status: number }).status, status);
      assert.doesNotMatch(String(error), /Private database/);
      return true;
    });
  }
  const stale = await fixture({ confirmDescription: false });
  await assert.rejects(stale.methods.setRuntimeRoutineDescription(identity, { runtimeId, routineId: "digest", description: "Changed" }), /confirm/i);
  const failedRead = await fixture({ descriptionReadError: true });
  const catalog = await failedRead.methods.getRuntimeRoutines(identity) as { runtimes: Array<{ available: boolean; canEditDescription: boolean }> };
  assert.equal(catalog.runtimes[0].available, false);
  assert.equal(catalog.runtimes[0].canEditDescription, false);
});

 test("retained exact source survives native deletion and bridge outage",async()=>{
 const app=await fixture({retained:true,missingRoutine:true,offline:true});
 await app.methods.getRuntimeRoutineOutput(identity,{runtimeId,routineId:"digest"});
 assert.equal(app.requests.length,0);assert.equal(app.outputRequests.length,1);
 assert.ok(app.filters.some(([table,key,value])=>table==="runtime_cron_sources"&&key==="profile"&&value==="default"));
 const failed=await fixture({historyError:true});
 await assert.rejects(failed.methods.getRuntimeRoutineOutput(identity,{runtimeId,routineId:"digest"}),/permissions could not/);
 assert.equal(failed.outputRequests.length,0);
 });
