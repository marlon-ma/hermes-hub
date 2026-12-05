import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import ts from "typescript";
const runtimeId = "11111111-1111-4111-8111-111111111111";
const proposalRef = "22222222-2222-4222-8222-222222222222";
const approvalId = "33333333-3333-4333-8333-333333333333";
async function fixture(response?: () => Promise<Response>, token = "test-secret") {
  const source = await readFile(new URL("./approval-sync.ts", import.meta.url), "utf8");
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports: Record<string, (runtime: string, proposal: string) => Promise<boolean>> = {};
  const requests: { url: string; init: RequestInit }[] = [];
  const timeouts: number[] = [];
  new Function("require", "exports", "process", "fetch", "AbortSignal", js)(
    (name: string) => name === "server-only" ? {} : { APPROVAL_REFERENCE: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i }, exports,
    { env: { HERMES_HUB_BRIDGE_TOKEN: token, HERMES_WORKER_BRIDGE_URL: "http://worker:8788/" } },
    async (url: string, init: RequestInit) => { requests.push({ url, init }); return response ? response() : Response.json({ runtimeId, proposalRef, approvalId, synced: true }); },
    { timeout: (ms: number) => { timeouts.push(ms); return new AbortController().signal; } },
  );
  return { sync: exports.syncWorkerApproval, requests, timeouts };
}
test("direct sync authenticates exact runtime/reference and bounds response wait", async () => {
  const app = await fixture();
  assert.equal(await app.sync(runtimeId, proposalRef), true);
  assert.equal(app.requests[0].url, "http://worker:8788/v1/approvals/sync");
  assert.deepEqual(JSON.parse(app.requests[0].init.body as string), { runtime_id: runtimeId, proposal_ref: proposalRef });
  assert.equal(new Headers(app.requests[0].init.headers).get("Authorization"), "Bearer test-secret");
  assert.equal(app.requests[0].init.cache, "no-store");
  assert.deepEqual(app.timeouts, [3000]);
});
test("invalid references and missing credentials do not call worker", async () => {
  const app = await fixture();
  assert.equal(await app.sync("invalid", proposalRef), false);
  assert.equal(await app.sync(runtimeId, "invalid"), false);
  assert.equal(app.requests.length, 0);
  const missing = await fixture(undefined, "");
  assert.equal(await missing.sync(runtimeId, proposalRef), false);
  assert.equal(missing.requests.length, 0);
});
test("outages and mismatched acknowledgements return recovery result without throwing", async () => {
  for (const response of [
    async () => new Response("unavailable", { status: 503 }),
    async () => { throw new DOMException("timed out", "TimeoutError"); },
    async () => Response.json({ runtimeId: approvalId, proposalRef, approvalId, synced: true }),
    async () => Response.json({ runtimeId, proposalRef: approvalId, approvalId, synced: true }),
    async () => Response.json({ runtimeId, proposalRef, approvalId: "invalid", synced: true }),
  ]) {
    const app = await fixture(response);
    assert.equal(await app.sync(runtimeId, proposalRef), false);
  }
});
