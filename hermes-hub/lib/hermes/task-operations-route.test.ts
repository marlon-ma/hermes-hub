import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("../../app/api/tasks/ops/route.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const operationId = "30000000-0000-4000-8000-000000000001";

function fixture(options: { signedOut?: boolean; databaseError?: boolean; rows?: unknown[] } = {}) {
  const filters: [string, unknown][] = [];
  let reads = 0;
  class AuthError extends Error { status = 401; }
  const query = {
    select() { return query; },
    eq(name: string, value: unknown) { filters.push([name, value]); return query; },
    async in(name: string, value: unknown) {
      filters.push([name, value]);
      return { data: options.rows ?? [], error: options.databaseError ? new Error("database unavailable") : null };
    },
  };
  const dependencies: Record<string, unknown> = {
    "next/server": { NextResponse: Response },
    "@/lib/hermes/dashboard-identity": {
      DashboardAuthError: AuthError,
      requireDashboardIdentity: async () => {
        if (options.signedOut) throw new AuthError("Sign in required.");
        return { organizationId: "current-org", userId: "current-person" };
      },
    },
    "@/lib/supabase/server": { createClient: async () => {
      reads += 1;
      return { from(name: string) { assert.equal(name, "runtime_agent_task_ops"); return query; } };
    } },
  };
  const routes: { GET?: (request: Request) => Promise<Response> } = {};
  new Function("require", "exports", compiled)((name: string) => {
    assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
    return dependencies[name];
  }, routes);
  return {
    filters,
    reads: () => reads,
    request: (ids = operationId) => routes.GET!(new Request(`https://hub.example/api/tasks/ops?ids=${encodeURIComponent(ids)}`)),
  };
}

test("operation status is authenticated and always filters by organization and requester", async () => {
  const row = { id: operationId, status: "failed", error: "Worker could not stop" };
  const app = fixture({ rows: [row] });
  const response = await app.request(`${operationId},${operationId}`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(app.filters, [["organization_id", "current-org"], ["requested_by", "current-person"], ["id", [operationId]]]);
  assert.deepEqual(await response.json(), { operations: [row] });
  const denied = fixture({ signedOut: true });
  assert.equal((await denied.request()).status, 401);
  assert.equal(denied.reads(), 0);
});

test("invalid and oversized operation batches never reach the database", async () => {
  const tooMany = Array.from({ length: 51 }, (_, i) => `30000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`).join(",");
  for (const ids of ["", "invalid", `${operationId},x`, tooMany]) {
    const app = fixture();
    assert.equal((await app.request(ids)).status, 400);
    assert.equal(app.reads(), 0);
  }
});

test("missing operation rows are not invented as successful; database failure stays retryable", async () => {
  assert.deepEqual(await (await fixture().request()).json(), { operations: [] });
  const response = await fixture({ databaseError: true }).request();
  assert.equal(response.status, 502);
  assert.match((await response.json()).error, /Could not check task actions/);
});
