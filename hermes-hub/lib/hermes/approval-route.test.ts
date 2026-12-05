import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import * as emailEdit from "./email-approval-edit.ts";

const source = await readFile(new URL("../../app/api/approvals/[approvalId]/route.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const id = "c333386d-60e4-43c5-8a6a-ae484f8d0824";
const runtimeId = "ed9e9db2-6b85-484f-b5cf-6e703c61be8e";

function fixture(options: { data?: unknown; authError?: boolean; initiallyMissing?: boolean; noRuntimeAccess?: boolean; syncFails?: boolean } = {}) {
  const filters: [string, unknown][] = [];
  const updates: unknown[] = [];
  const syncs: string[][] = [];
  let synced = false;
  class AuthError extends Error { status = 401; }
  const query = {
    select() { return query; },
    update(value: unknown) { updates.push(value); return query; },
    eq(name: string, value: unknown) { filters.push([name, value]); return query; },
    or(value: string) { filters.push(["or", value]); return query; },
    gt(name: string, value: unknown) { filters.push([name, value]); return query; },
    async maybeSingle() { return { data: options.initiallyMissing && !synced ? null : "data" in options ? options.data : { id, status: "pending", runtime_id: runtimeId, proposal_ref: id }, error: null }; },
  };
  const modules: Record<string, unknown> = {
    "next/server": { NextResponse: Response },
    "@/lib/hermes/email-approval-edit": emailEdit,
    "@/lib/hermes/approval-sync": { syncWorkerApproval: async (...args: string[]) => {
      syncs.push(args);
      if (options.syncFails) return false;
      synced = true;
      return true;
    } },
    "@/lib/hermes/runtime-target": { resolveAuthorizedRuntime: async () => {
      if (options.noRuntimeAccess) throw new Error("no access");
      return { runtimeId };
    } },
    "@/lib/hermes/audit": { recordAuditEvent: async () => {} },
    "@/lib/hermes/dashboard-identity": { DashboardAuthError: AuthError, requireDashboardIdentity: async () => {
      if (options.authError) throw new AuthError("Sign in required.");
      return { organizationId: "org-owner", userId: "owner" };
    } },
    "@/lib/supabase/server": { createClient: async () => ({ from: () => query }) },
  };
  const routes: Record<string, (request: Request, context: { params: Promise<{ approvalId: string }> }) => Promise<Response>> = {};
  new Function("require", "exports", compiled)((name: string) => {
    assert.ok(name in modules, `Unexpected dependency: ${name}`);
    return modules[name];
  }, routes);
  return { filters, updates, syncs, request: async (method: string, body?: string) => {
    assert.equal(typeof routes[method], "function", `${method} approval route exists`);
    return routes[method](new Request(`https://hub.example/api/approvals/${id}`, { method, ...(body === undefined ? {} : { body }) }), { params: Promise.resolve({ approvalId: id }) });
  } };
}

test("inline card lookup is authenticated and scoped to both owner and organization", async () => {
  const app = fixture();
  const response = await app.request("GET");
  assert.equal(response.status, 200);
  assert.ok(app.filters.some(([key, value]) => key === "organization_id" && value === "org-owner"));
  assert.ok(app.filters.some(([key, value]) => key === "user_id" && value === "owner"));
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  assert.deepEqual(app.updates, []);
  assert.equal((await fixture({ authError: true }).request("GET")).status, 401);
  assert.equal((await fixture({ data: null }).request("GET")).status, 404);
});

test("first card read registers an owned proposal directly without a poll tick", async () => {
  const app = fixture({ initiallyMissing: true });
  const response = await app.request("GET");
  assert.equal(response.status, 200);
  assert.deepEqual(app.syncs, [[runtimeId, id]]);
  const blocked = fixture({ initiallyMissing: true, noRuntimeAccess: true });
  assert.equal((await blocked.request("GET")).status, 404);
  assert.deepEqual(blocked.syncs, []);
});

test("saved decision is delivered immediately using the owned row, never caller-supplied runtime", async () => {
  const app = fixture();
  assert.equal((await app.request("PATCH", JSON.stringify({ decision: "approved", runtime_id: "other", proposal_ref: "forged" }))).status, 200);
  assert.deepEqual(app.syncs, [[runtimeId, id]]);
  const offline = fixture({ syncFails: true });
  assert.equal((await offline.request("PATCH", '{"decision":"approved"}')).status, 200);
  assert.equal(offline.updates.length, 1, "a committed approval must not become a failed save when recovery is needed");
});

test("approval mutation rejects malformed JSON without writing and preserves expiry/owner guards", async () => {
  for (const body of ["{", "null", "[]", '{"decision":"always"}']) {
    const app = fixture();
    assert.equal((await app.request("PATCH", body)).status, 400);
    assert.deepEqual(app.updates, []);
  }
  const app = fixture();
  const response = await app.request("PATCH", '{"decision":"approved","payload_summary":{"to":"tampered"}}');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).status, "approved");
  assert.deepEqual(Object.keys(app.updates[0] as object).sort(), ["resolved_at", "status"]);
  assert.ok(app.filters.some(([key, value]) => key === "status" && value === "pending"));
  assert.ok(app.filters.some(([key]) => key === "expires_at"));
  assert.ok(app.filters.some(([key, value]) => key === "user_id" && value === "owner"));
  assert.equal((await fixture({ data: null }).request("PATCH", '{"decision":"approved"}')).status, 409);
});

test("email edits are saved with approval and cannot mutate unrelated actions", async () => {
  const edit = { to: ["new@example.test"], cc: [], bcc: [], subject: "Updated", body: "Exact replacement" };
  const app = fixture({ data: { id, payload_summary: { toolkit: "gmail", tool: "GMAIL_SEND_EMAIL" } } });
  assert.equal((await app.request("PATCH", JSON.stringify({ decision: "approved", emailEdit: edit }))).status, 200);
  assert.deepEqual((app.updates[0] as Record<string, unknown>).email_edit, edit);
  assert.equal((await fixture().request("PATCH", JSON.stringify({ decision: "denied", emailEdit: edit }))).status, 400);
  const other = fixture({ data: { id, payload_summary: { toolkit: "github" } } });
  assert.equal((await other.request("PATCH", JSON.stringify({ decision: "approved", emailEdit: edit }))).status, 409);
  assert.deepEqual(other.updates, []);
});
