import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("../../app/api/tasks/routines/route.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
function fixture(options: { signedOut?: boolean; crossOrigin?: boolean; throttled?: boolean; denied?: boolean } = {}) {
  let reads = 0, writes = 0;
  const descriptionWrites: unknown[] = [];
  class AuthError extends Error { status = 401; }
  class AccessError extends Error { status = 403; }
  const identity = { userId: "owner", organizationId: "org" };
  const dependencies: Record<string, unknown> = {
    "next/server": { NextResponse: Response },
    "@/lib/hermes/dashboard-identity": { DashboardAuthError: AuthError, requireDashboardIdentity: async () => { if (options.signedOut) throw new AuthError("Sign in required."); return identity; } },
    "@/lib/hermes/runtime-routines": {
      RoutineAccessError: AccessError,
      createRuntimeRoutine: async (_caller: unknown, input: unknown) => { writes++; return input; },
      getRuntimeRoutines: async (caller: unknown) => { assert.deepEqual(caller, identity); reads++; return { runtimes: [] }; },
      setRuntimeRoutineEnabled: async (caller: unknown, input: unknown) => { assert.deepEqual(caller, identity); writes++; if (options.denied) throw new AccessError("No permission."); return input; },
      setRuntimeRoutineDescription: async (caller: unknown, input: unknown) => { assert.deepEqual(caller, identity); writes++; if (options.denied) throw new AccessError("No permission."); descriptionWrites.push(input); return input; },
    },
    "@/lib/hermes/rate-limit": { crossOriginBlocked: () => options.crossOrigin, rateLimit: () => !options.throttled },
  };
  const routes: { GET?: () => Promise<Response>; POST?: (request: Request) => Promise<Response>; PATCH?: (request: Request) => Promise<Response> } = {};
  new Function("require", "exports", compiled)((name: string) => { assert.ok(name in dependencies, name); return dependencies[name]; }, routes);
  return { post: (body: unknown) => routes.POST!(new Request("https://hub.test/api/tasks/routines", { method: "POST", body: JSON.stringify(body) })), counts: () => ({ reads, writes }), descriptionWrites, get: () => routes.GET!(), patch: (body: unknown) => routes.PATCH!(new Request("https://hub.test/api/tasks/routines", { method: "PATCH", body: JSON.stringify(body) })) };
}
const valid = { runtimeId: "runtime", routineId: "digest", enabled: false };

test("routine reads and mutations require identity before scheduler access", async () => {
  const app = fixture({ signedOut: true });
  assert.equal((await app.get()).status, 401);
  assert.equal((await app.patch(valid)).status, 401);
  assert.deepEqual(app.counts(), { reads: 0, writes: 0 });
});

test("cross-origin requests, excessive mutations, and unsupported input cannot write schedules", async () => {
  for (const [options, expected] of [[{ crossOrigin: true }, 403], [{ throttled: true }, 429]] as const) {
    const app = fixture(options);
    assert.equal((await app.patch(valid)).status, expected);
    assert.equal(app.counts().writes, 0);
  }
  for (const body of [null, [], { ...valid, enabled: "false" }, { ...valid, action: "delete" }, { routineId: "digest", enabled: false }]) {
    const app = fixture();
    assert.equal((await app.patch(body)).status, 400);
    assert.equal(app.counts().writes, 0);
  }
});

test("routine responses preserve authorization failures and never cache mutable schedules", async () => {
  assert.equal((await fixture({ denied: true }).patch(valid)).status, 403);
  const app = fixture();
  const response = await app.patch(valid);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await response.json(), { routine: valid });
  assert.equal((await app.get()).headers.get("Cache-Control"), "no-store");
});

test("description PATCH is metadata-only, accepts empty text, and preserves auth guards", async () => {
  for (const description of ["A useful explanation", ""]) {
    const app = fixture();
    const body = { runtimeId: "runtime", routineId: "digest", description };
    const response = await app.patch(body);
    assert.equal(response.status, 200);
    assert.deepEqual(app.descriptionWrites, [body]);
    assert.deepEqual(await response.json(), { routine: body });
    assert.equal(response.headers.get("Cache-Control"), "no-store");
  }
  const body = { runtimeId: "runtime", routineId: "digest", description: "Description" };
  for (const [options, status] of [[{ signedOut: true }, 401], [{ crossOrigin: true }, 403], [{ throttled: true }, 429], [{ denied: true }, 403]] as const) {
    const app = fixture(options);
    assert.equal((await app.patch(body)).status, status);
    assert.deepEqual(app.descriptionWrites, []);
  }
  for (const bad of [{ ...body, enabled: false }, { ...body, description: null }, { ...body, description: "x".repeat(601) }, { ...body, prompt: "change execution" }]) {
    const app = fixture();
    assert.equal((await app.patch(bad)).status, 400);
    assert.equal(app.counts().writes, 0);
  }
});

test("installation scope is forwarded but browser-supplied native profiles are rejected", async () => {
  const app=fixture();const body={runtimeId:"runtime",routineId:"same",installationId:"installation",description:"Named profile"};
  assert.equal((await app.patch(body)).status,200);assert.deepEqual(app.descriptionWrites,[body]);
  assert.equal((await app.patch({...body,profile:"other"})).status,400);
});
test("create route validates its distinct shape and sends the selected Agent identity", async()=>{
  const app=fixture();const body={op:"add",runtimeId:"runtime",installationId:"installation",name:"Daily",schedule:"0 9 * * *",prompt:"Research"};
  const response=await app.post(body);assert.equal(response.status,201);
  assert.deepEqual(await response.json(),{routine:{runtimeId:"runtime",installationId:"installation",name:"Daily",schedule:"0 9 * * *",prompt:"Research"},created:true});
  assert.equal((await app.post({...body,profile:"other"})).status,400);
});
