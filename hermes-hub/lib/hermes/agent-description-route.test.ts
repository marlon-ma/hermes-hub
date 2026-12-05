import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const agentId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

async function fixture(options: { signedOut?: boolean; error?: { code: string }; data?: unknown } = {}) {
  const source = await readFile(new URL("../../app/api/agents/[agentId]/description/route.ts", import.meta.url), "utf8").catch(() => null);
  assert.ok(source, "Agent description endpoint must exist");
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  class AuthError extends Error { status = 401; }
  const calls: { name: string; payload: unknown }[] = [];
  const dependencies: Record<string, unknown> = {
    "next/server": { NextResponse: Response },
    "@/lib/hermes/dashboard-identity": {
      DashboardAuthError: AuthError,
      requireDashboardIdentity: async () => {
        if (options.signedOut) throw new AuthError("Sign in required.");
        return { userId: "owner", organizationId: "org" };
      },
    },
    "@/lib/supabase/server": { createClient: async () => ({
      rpc: async (name: string, payload: { target_description: string }) => {
        calls.push({ name, payload });
        return { data: options.data === undefined ? { agent_id: agentId, description: payload.target_description } : options.data, error: options.error ?? null };
      },
    }) },
  };
  const routes: { GET?: (request: Request, context: { params: Promise<{ agentId: string }> }) => Promise<Response>; PATCH?: (request: Request, context: { params: Promise<{ agentId: string }> }) => Promise<Response> } = {};
  new Function("require", "exports", compiled)((name: string) => {
    assert.ok(name in dependencies, `Unexpected dependency ${name}`);
    return dependencies[name];
  }, routes);
  return {
    calls,
    get: () => routes.GET!(new Request("https://hub.example/api/agents/id/description"), { params: Promise.resolve({ agentId }) }),
    request: (body: unknown, id = agentId, raw = false) => routes.PATCH!(new Request("https://hub.example/api/agents/id/description", {
      method: "PATCH", headers: { "content-type": "application/json" }, body: raw ? String(body) : JSON.stringify(body),
    }), { params: Promise.resolve({ agentId: id }) }),
  };
}

test("description endpoint saves and clears only the requested metadata", async () => {
  for (const description of ["  Research and report.  ", "", "😀".repeat(600)]) {
    const app = await fixture();
    const response = await app.request({ description, instructions: "must not be written", status: "active" });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { agent_id: agentId, description: description.trim(), projection_status: "pending" });
    assert.deepEqual(app.calls, [{ name: "set_agent_description", payload: { target_definition_id: agentId, target_description: description.trim() } }]);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  const app = await fixture();
  assert.equal((await app.request({ description: "Uppercase UUID" }, agentId.toUpperCase())).status, 200);
  assert.deepEqual(app.calls, [{ name: "set_agent_description", payload: { target_definition_id: agentId, target_description: "Uppercase UUID" } }]);
});

test("description endpoint rejects invalid input before any mutation", async () => {
  for (const body of [{}, null, [], { description: null }, { description: 42 }, { description: "x".repeat(601) }, { description: "😀".repeat(601) }]) {
    const app = await fixture();
    assert.equal((await app.request(body)).status, 400);
    assert.equal(app.calls.length, 0);
  }
  const app = await fixture();
  assert.equal((await app.request({ description: "ok" }, "invalid")).status, 400);
  assert.equal((await app.request("{", agentId, true)).status, 400);
  assert.equal(app.calls.length, 0);
});

test("authentication and database authorization failures do not become successful edits", async () => {
  const signedOut = await fixture({ signedOut: true });
  assert.equal((await signedOut.request({ description: "updated" })).status, 401);
  assert.equal(signedOut.calls.length, 0);
  for (const [options, status] of [
    [{ error: { code: "42501" } }, 404],
    [{ error: { code: "23514" } }, 400],
    [{ error: { code: "08006" } }, 502],
    [{ data: null }, 502],
  ] as const) {
    const app = await fixture(options);
    assert.equal((await app.request({ description: "updated" })).status, status);
  }
});

test("description confirmation read exposes exact status and preserves unavailable errors", async () => {
 const app=await fixture({data:{status:"conflict",description:"Current Hub text",revision:2,description_hash:"hash",sources:[]}});
 const response=await app.get();assert.equal(response.status,200);assert.equal((await response.json()).status,"conflict");
 assert.deepEqual(app.calls,[{name:"get_agent_description_projection",payload:{target_definition_id:agentId}}]);
 const broken=await fixture({error:{code:"08006"}});assert.equal((await broken.get()).status,502);
 const signedOut=await fixture({signedOut:true});assert.equal((await signedOut.get()).status,401);
});
