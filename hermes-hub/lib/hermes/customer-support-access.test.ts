import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("../../app/api/agents/customer-support/route.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

// Execute the real GET handler with auth and Intercom IO replaced. The security
// assertion is that unauthorized callers never reach the shared customer data.
function fixture(role: string | undefined) {
  let inboxReads = 0;
  class AuthError extends Error { status = 401; }
  class IntercomError extends Error { status = 502; }
  const modules: Record<string, unknown> = {
    "next/server": { NextResponse: Response },
    "@/lib/hermes/dashboard-identity": {
      DashboardAuthError: AuthError,
      requireDashboardIdentity: async () => ({ userId: "signed-in-user", role }),
    },
    "@/lib/intercom/customer-support": {
      IntercomSupportError: IntercomError,
      getCustomerSupportInbox: async () => {
        inboxReads += 1;
        return { connected: true, cases: [{ id: "case-1", customer: "Private customer" }] };
      },
    },
  };
  const exports: { GET?: (request: Request) => Promise<Response> } = {};
  new Function("require", "exports", compiled)((name: string) => {
    assert.ok(name in modules, `Unexpected route dependency: ${name}`);
    return modules[name];
  }, exports);
  return {
    get: () => exports.GET!(new Request("https://hub.example/api/agents/customer-support")),
    inboxReads: () => inboxReads,
  };
}

for (const role of ["employee", "member", undefined]) {
  test(`customer inbox refuses ${role ?? "missing"} role before reading Intercom`, async () => {
    const app = fixture(role);
    const response = await app.get();
    assert.equal(response.status, 404);
    assert.equal(app.inboxReads(), 0);
    assert.deepEqual(await response.json(), { error: "Not found." });
  });
}

for (const role of ["admin", "security_admin"]) {
  test(`customer inbox remains available to ${role}`, async () => {
    const app = fixture(role);
    const response = await app.get();
    assert.equal(response.status, 200);
    assert.equal(app.inboxReads(), 1);
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    assert.deepEqual(await response.json(), {
      connected: true,
      cases: [{ id: "case-1", customer: "Private customer" }],
    });
  });
}
