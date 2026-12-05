// Unit tests for server/hub-office-adapter.js — node:test only, no vitest:
// the vendored suite covers upstream code; this file stays dependency-free.
//
// The adapter reads OFFICE_STATE_DIR / HERMES_RUNTIME_TARGETS_FILE into
// module-level consts at require time, so env is set BEFORE the dynamic
// import below.

import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const SECRET = "test-office-gateway-secret-0123456789abcdef"; // >= 32 chars

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "office-state-"));
const targetsDir = fs.mkdtempSync(path.join(os.tmpdir(), "office-targets-"));
const targetsFile = path.join(targetsDir, "targets.json");
// One fixture with all runtime ids: loadRuntimeTarget caches the file for 5s,
// so rewriting it between assertions would not be observed.
fs.writeFileSync(
  targetsFile,
  JSON.stringify({
    rt1: { base_url: "http://127.0.0.1:9", api_key: "k", profile: "default" },
    rt2: { base_url: "http://127.0.0.1:9/", api_key: "" },
  }),
);

process.env.OFFICE_GATEWAY_SECRET = SECRET;
process.env.HERMES_RUNTIME_TARGETS_FILE = targetsFile;
process.env.OFFICE_STATE_DIR = stateDir;

const {
  default: {
    verifyOfficeToken,
    loadRuntimeTarget,
    getTenant,
    handleMethod,
    extractConnectToken,
    _internal,
  },
} = await import("./hub-office-adapter.js");

// Mirror of lib/hermes/office-token.ts mintOfficeToken().
function mintToken(payload, secret = SECRET) {
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(payloadB64).digest("base64url");
  return `${payloadB64}.${sig}`;
}

function claimsFor(uid, org, rt = "rt1") {
  return { v: 1, uid, org, rt, mode: "personal", exp: Math.floor(Date.now() / 1000) + 300 };
}

const noopSend = () => {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// 1. Token roundtrip
// ---------------------------------------------------------------------------

test("verifyOfficeToken accepts a hub-minted token", () => {
  const payload = claimsFor("user-1", "org-1");
  const claims = verifyOfficeToken(mintToken(payload), SECRET);
  assert.ok(claims, "valid token should verify");
  assert.equal(claims.uid, "user-1");
  assert.equal(claims.org, "org-1");
  assert.equal(claims.rt, "rt1");
  assert.equal(claims.mode, "personal");
});

test("verifyOfficeToken rejects a tampered signature", () => {
  const token = mintToken(claimsFor("user-1", "org-1"));
  const flipped = token.slice(0, -1) + (token.endsWith("A") ? "B" : "A");
  assert.equal(verifyOfficeToken(flipped, SECRET), null);
  // Signed with a different secret entirely.
  assert.equal(verifyOfficeToken(mintToken(claimsFor("u", "o"), "x".repeat(40)), SECRET), null);
});

test("verifyOfficeToken rejects an expired token", () => {
  const payload = { ...claimsFor("user-1", "org-1"), exp: Math.floor(Date.now() / 1000) - 10 };
  assert.equal(verifyOfficeToken(mintToken(payload), SECRET), null);
  // exp exactly now is also rejected (<=).
  const nowMs = Date.now();
  const atNow = { ...claimsFor("user-1", "org-1"), exp: Math.floor(nowMs / 1000) };
  assert.equal(verifyOfficeToken(mintToken(atNow), SECRET, Math.floor(nowMs / 1000) * 1000), null);
});

test("verifyOfficeToken rejects malformed tokens and payloads", () => {
  assert.equal(verifyOfficeToken("", SECRET), null);
  assert.equal(verifyOfficeToken("no-dot-here", SECRET), null);
  assert.equal(verifyOfficeToken(".sig-with-empty-payload", SECRET), null);
  assert.equal(verifyOfficeToken(null, SECRET), null);
  assert.equal(verifyOfficeToken(mintToken(claimsFor("u", "o")), ""), null);
  // Correctly signed but the payload segment is not JSON.
  const junk = Buffer.from("not json {{").toString("base64url");
  const sig = crypto.createHmac("sha256", SECRET).update(junk).digest("base64url");
  assert.equal(verifyOfficeToken(`${junk}.${sig}`, SECRET), null);
});

test("verifyOfficeToken rejects wrong version and missing claims", () => {
  assert.equal(verifyOfficeToken(mintToken({ ...claimsFor("u", "o"), v: 2 }), SECRET), null);
  for (const missing of ["uid", "org", "rt", "exp"]) {
    const payload = claimsFor("u", "o");
    delete payload[missing];
    assert.equal(verifyOfficeToken(mintToken(payload), SECRET), null, `missing ${missing}`);
  }
});

test("verifyOfficeToken validates the mode claim and defaults it to company", () => {
  const company = verifyOfficeToken(mintToken({ ...claimsFor("u", "o"), mode: "company" }), SECRET);
  assert.equal(company.mode, "company");
  const personal = verifyOfficeToken(mintToken(claimsFor("u", "o")), SECRET);
  assert.equal(personal.mode, "personal");
  // A token minted before the mode claim existed still verifies, as company.
  const legacy = { v: 1, uid: "u", org: "o", rt: "rt1", exp: Math.floor(Date.now() / 1000) + 300 };
  assert.equal(verifyOfficeToken(mintToken(legacy), SECRET).mode, "company");
  // An unknown mode is rejected outright, never coerced.
  for (const mode of ["root", "", 42, null, {}]) {
    assert.equal(
      verifyOfficeToken(mintToken({ ...claimsFor("u", "o"), mode }), SECRET),
      null,
      `mode ${JSON.stringify(mode)}`,
    );
  }
});

// ---------------------------------------------------------------------------
// 2. extractConnectToken
// ---------------------------------------------------------------------------

test("extractConnectToken prefers params.auth.token, falls back to params.token", () => {
  assert.equal(extractConnectToken({ auth: { token: "a" }, token: "b" }), "a");
  assert.equal(extractConnectToken({ token: "b" }), "b");
  assert.equal(extractConnectToken({ auth: { token: "" }, token: "b" }), "b");
  assert.equal(extractConnectToken({}), "");
  assert.equal(extractConnectToken(null), "");
  assert.equal(extractConnectToken({ auth: { token: 42 }, token: 7 }), "");
});

// ---------------------------------------------------------------------------
// 3. Tenant isolation
// ---------------------------------------------------------------------------

test("agents and history are isolated between tenants", async () => {
  const tenantA = getTenant(claimsFor("userA", "orgA"));
  const tenantB = getTenant(claimsFor("userB", "orgB"));
  assert.notEqual(tenantA, tenantB);
  assert.equal(getTenant(claimsFor("userA", "orgA")), tenantA, "tenant map keyed by org:uid:mode");

  const created = await handleMethod(tenantA, "agents.create", { name: "Coder" }, "r1", noopSend);
  assert.equal(created.ok, true);
  const newId = created.payload.agentId;
  assert.ok(newId);

  const listA = await handleMethod(tenantA, "agents.list", {}, "r2", noopSend);
  const listB = await handleMethod(tenantB, "agents.list", {}, "r3", noopSend);
  assert.ok(listA.payload.agents.some((a) => a.id === newId), "tenant A sees its agent");
  assert.ok(!listB.payload.agents.some((a) => a.id === newId), "tenant B must not see A's agent");

  // Same sessionKey, separate histories: seed A's in-memory history directly.
  const sessionKey = "agent:default:main";
  tenantA.history.set(sessionKey, [{ role: "user", content: "hello from A" }]);
  const histA = await handleMethod(tenantA, "chat.history", { sessionKey }, "r4", noopSend);
  const histB = await handleMethod(tenantB, "chat.history", { sessionKey }, "r5", noopSend);
  assert.equal(histA.payload.messages.length, 1);
  assert.equal(histA.payload.messages[0].content, "hello from A");
  assert.deepEqual(histB.payload.messages, [], "tenant B's history for the same key is empty");
});

test("company and personal tenants of one identity are distinct namespaces", async () => {
  const company = getTenant({ ...claimsFor("userM", "orgM"), mode: "company" });
  const personal = getTenant({ ...claimsFor("userM", "orgM"), mode: "personal" });
  assert.notEqual(company, personal, "same (org,uid), different mode, different tenant");
  assert.notEqual(company.sendEventFns, personal.sendEventFns, "fan-out sets are per mode");
  assert.equal(company.mode, "company");
  assert.equal(personal.mode, "personal");

  const created = await handleMethod(company, "agents.create", { name: "Company Only" }, "mm1", noopSend);
  assert.equal(created.ok, true);
  const newId = created.payload.agentId;
  const personalList = await handleMethod(personal, "agents.list", {}, "mm2", noopSend);
  assert.ok(
    !personalList.payload.agents.some((a) => a.id === newId),
    "the personal office must not see company agents",
  );

  // Same sessionKey, separate histories across modes.
  const sessionKey = "agent:default:main";
  company.history.set(sessionKey, [{ role: "user", content: "company secret" }]);
  const histPersonal = await handleMethod(personal, "chat.history", { sessionKey }, "mm3", noopSend);
  assert.deepEqual(histPersonal.payload.messages, []);

  // Distinct on-disk state: company keeps the pre-mode layout, personal hangs
  // under its own subdirectory of the same identity.
  const companyFile = _internal.tenantStateFile(company);
  const personalFile = _internal.tenantStateFile(personal);
  assert.notEqual(companyFile, personalFile);
  assert.equal(path.dirname(personalFile), path.join(path.dirname(companyFile), "personal"));
});

test("broadcast events only reach the same tenant's connections", async () => {
  const tenantA = getTenant(claimsFor("userA", "orgA"));
  const tenantB = getTenant(claimsFor("userB", "orgB"));
  assert.notEqual(tenantA.sendEventFns, tenantB.sendEventFns, "fan-out sets are per tenant");

  const eventsA = [];
  const eventsB = [];
  const fnA = (frame) => eventsA.push(frame);
  const fnB = (frame) => eventsB.push(frame);
  tenantA.sendEventFns.add(fnA);
  tenantB.sendEventFns.add(fnB);
  try {
    // (Formerly seeded through the fake cron.run 3s success — deleted; the
    // fan-out path itself is what this test pins.)
    _internal.broadcastEvent(tenantA, { type: "event", event: "cron", payload: { jobId: "j1" } });
    assert.ok(
      eventsA.some((f) => f.event === "cron" && f.payload?.jobId === "j1"),
      "tenant A receives its broadcast",
    );
    assert.equal(eventsB.length, 0, "tenant B receives nothing");
  } finally {
    tenantA.sendEventFns.delete(fnA);
    tenantB.sendEventFns.delete(fnB);
  }
});

// ---------------------------------------------------------------------------
// 4. loadRuntimeTarget
// ---------------------------------------------------------------------------

test("loadRuntimeTarget resolves base_url + profile and api_key", () => {
  const target = loadRuntimeTarget("rt1");
  assert.equal(target.baseUrl, "http://127.0.0.1:9/p/default");
  assert.equal(target.apiKey, "k");
});

test("loadRuntimeTarget strips trailing slash and skips /p/ without profile", () => {
  const target = loadRuntimeTarget("rt2");
  assert.equal(target.baseUrl, "http://127.0.0.1:9");
  assert.equal(target.apiKey, "");
});

test("loadRuntimeTarget throws for an unknown runtime id", () => {
  assert.throws(() => loadRuntimeTarget("rt-missing"), /rt-missing is not in the targets file/);
});

// ---------------------------------------------------------------------------
// 5. State persistence under OFFICE_STATE_DIR
// ---------------------------------------------------------------------------

test("agents.create persists tenant state to <state>/<org>/<uid>/state.json", async () => {
  const tenant = getTenant(claimsFor("userC", "orgC"));
  const created = await handleMethod(tenant, "agents.create", { name: "Persist Me" }, "p1", noopSend);
  const newId = created.payload.agentId;
  await sleep(700); // saveTenantState debounces writes by 500ms

  // The on-disk path segments carry a hash suffix (pathSegment) so distinct
  // tenants can't collide, so derive the path from the adapter rather than
  // hardcoding it — but assert it still lands under stateDir per tenant.
  const stateFile = _internal.tenantStateFile(tenant);
  assert.ok(stateFile.startsWith(stateDir), `expected ${stateFile} under ${stateDir}`);
  assert.ok(fs.existsSync(stateFile), `expected ${stateFile}`);
  const data = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  const saved = data.registry.find((a) => a.id === newId);
  assert.ok(saved, "created agent is in the persisted registry");
  assert.equal(saved.name, "Persist Me");
  // The orchestrator itself is never persisted.
  assert.ok(!data.registry.some((a) => a.id === "default"));
});

// ---------------------------------------------------------------------------
// 6. Unknown-method dispatch
// ---------------------------------------------------------------------------

test("tasks.create returns an error frame instead of a silent {}", async () => {
  const tenant = getTenant(claimsFor("userD", "orgD"));
  const res = await handleMethod(tenant, "tasks.create", { title: "x" }, "m1", noopSend);
  assert.equal(res.ok, false);
  assert.equal(res.error.code, "method_not_supported");
  assert.equal(res.error.message, "method not supported: tasks.create");
});

test("unknown read-shaped methods keep the permissive {} default", async () => {
  const tenant = getTenant(claimsFor("userD", "orgD"));
  const res = await handleMethod(tenant, "something.unknown", {}, "m2", noopSend);
  assert.equal(res.ok, true);
  assert.deepEqual(res.payload, {});
});

// ---------------------------------------------------------------------------
// 7. tasks.* — runtime kanban bridge proxy (OFFICE_UNIFIED=1)
// ---------------------------------------------------------------------------

// Stub bridge: records every request and answers with a scripted response.
// The adapter reads OFFICE_UNIFIED / HERMES_BRIDGE_URL / HERMES_HUB_BRIDGE_TOKEN
// per call (not at require time), so setting them after import works.
const bridgeRequests = [];
let bridgeReply = () => ({ status: 200, payload: {} });
const bridgeServer = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = null;
    }
    bridgeRequests.push({
      method: req.method,
      url: req.url,
      auth: req.headers.authorization || "",
      body,
    });
    const { status, payload } = bridgeReply({ method: req.method, url: req.url, body });
    const out = JSON.stringify(payload);
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(out),
    });
    res.end(out);
  });
});
await new Promise((resolve) => bridgeServer.listen(0, "127.0.0.1", resolve));
bridgeServer.unref();
process.env.HERMES_BRIDGE_URL = `http://127.0.0.1:${bridgeServer.address().port}`;
process.env.HERMES_HUB_BRIDGE_TOKEN = "test-bridge-token";

async function withUnified(fn) {
  process.env.OFFICE_UNIFIED = "1";
  try {
    return await fn();
  } finally {
    delete process.env.OFFICE_UNIFIED;
  }
}

const bridgeBoardTask = (overrides = {}) => ({
  id: "T-1",
  runtimeId: "rt1",
  title: "Fix the build",
  status: "todo",
  assignee: null,
  priority: 0,
  result: null,
  sessionId: null,
  createdAt: "2026-08-25T00:00:00+00:00",
  startedAt: null,
  completedAt: null,
  syncedAt: "2026-08-25T00:01:00+00:00",
  latestSummary: null,
  attachments: [],
  parents: [],
  children: [],
  ...overrides,
});

test("flag off: tasks.list stays the empty stub and mutations stay rejected", async () => {
  const tenant = getTenant(claimsFor("userT", "orgT"));
  const before = bridgeRequests.length;
  const list = await handleMethod(tenant, "tasks.list", {}, "f1", noopSend);
  assert.equal(list.ok, true);
  assert.deepEqual(list.payload, { tasks: [] });
  for (const method of ["tasks.create", "tasks.update", "tasks.delete", "tasks.comment"]) {
    const res = await handleMethod(tenant, method, { id: "T-1", title: "x" }, "f2", noopSend);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "method_not_supported");
  }
  assert.equal(bridgeRequests.length, before, "flag off never touches the bridge");
});

test("tasks.list maps the bridge board to office cards", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userT", "orgT"));
    bridgeReply = () => ({
      status: 200,
      payload: {
        syncedAt: "2026-08-25T00:01:00+00:00",
        tasks: [
          bridgeBoardTask({ id: "T-1", status: "triage" }),
          bridgeBoardTask({
            id: "T-2",
            status: "running",
            assignee: "coder",
            startedAt: "2026-08-25T01:00:00+00:00",
            latestSummary: "half done",
          }),
          bridgeBoardTask({ id: "T-3", status: "blocked" }),
          bridgeBoardTask({
            id: "T-4",
            status: "done",
            result: "shipped",
            completedAt: "2026-08-25T02:00:00+00:00",
          }),
          { not: "a task" }, // malformed rows are dropped, not crashed on
        ],
      },
    });
    const res = await handleMethod(tenant, "tasks.list", {}, "l1", noopSend);
    assert.equal(res.ok, true);
    const request = bridgeRequests.at(-1);
    assert.equal(request.method, "GET");
    assert.equal(request.url, "/v1/board?runtime_id=rt1", "queries the tenant's token rt");
    assert.equal(request.auth, "Bearer test-bridge-token");
    const byId = Object.fromEntries(res.payload.tasks.map((t) => [t.id, t]));
    assert.equal(res.payload.tasks.length, 4);
    assert.equal(byId["T-1"].status, "todo", "triage maps to todo");
    assert.equal(byId["T-2"].status, "in_progress", "running maps to in_progress");
    assert.equal(byId["T-2"].assignedAgentId, "coder");
    assert.equal(byId["T-2"].description, "half done", "latestSummary becomes the description");
    assert.equal(byId["T-2"].updatedAt, "2026-08-25T01:00:00+00:00");
    assert.equal(byId["T-3"].status, "blocked");
    assert.equal(byId["T-4"].status, "done");
    assert.equal(byId["T-4"].description, "shipped", "result fills in when no summary");
    assert.equal(byId["T-4"].archived, false);
  }));

test("each mode's tenant queries the bridge with its own token rt", async () =>
  withUnified(async () => {
    // The hub mints company tokens with the company runtime id and personal
    // tokens with the personal one; the adapter must keep the two apart.
    const company = getTenant({ ...claimsFor("userM2", "orgM2", "rt1"), mode: "company" });
    const personal = getTenant(claimsFor("userM2", "orgM2", "rt2"));
    bridgeReply = () => ({ status: 200, payload: { syncedAt: null, tasks: [] } });
    await handleMethod(company, "tasks.list", {}, "mr1", noopSend);
    assert.equal(bridgeRequests.at(-1).url, "/v1/board?runtime_id=rt1");
    await handleMethod(personal, "tasks.list", {}, "mr2", noopSend);
    assert.equal(bridgeRequests.at(-1).url, "/v1/board?runtime_id=rt2");
  }));

test("tasks.create posts op=create and echoes the mapped card", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userT", "orgT"));
    bridgeReply = () => ({
      status: 200,
      payload: {
        ok: true,
        task: {
          id: "T-9",
          runtimeId: "rt1",
          title: "New card",
          status: "todo",
          assignee: "coder",
          priority: 0,
          result: null,
          sessionId: null,
          createdAt: "2026-08-25T03:00:00+00:00",
          startedAt: null,
          completedAt: null,
        },
      },
    });
    const res = await handleMethod(
      tenant,
      "tasks.create",
      { title: "New card", description: "the body", assignedAgentId: "coder" },
      "c1",
      noopSend,
    );
    assert.equal(res.ok, true);
    const request = bridgeRequests.at(-1);
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/v1/task");
    assert.equal(request.auth, "Bearer test-bridge-token");
    assert.deepEqual(request.body, {
      runtime_id: "rt1",
      op: "create",
      title: "New card",
      body: "the body",
      assignee: "coder",
    });
    assert.equal(res.payload.id, "T-9");
    assert.equal(res.payload.status, "todo");
    assert.equal(res.payload.assignedAgentId, "coder");
  }));

test("tasks.update maps status moves and assignee changes to bridge ops", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userT", "orgT"));
    bridgeReply = () => ({
      status: 200,
      payload: { ok: true, task: bridgeBoardTask({ id: "T-2", status: "done" }) },
    });
    const moved = await handleMethod(
      tenant,
      "tasks.update",
      { id: "T-2", status: "done" },
      "u1",
      noopSend,
    );
    assert.equal(moved.ok, true);
    assert.deepEqual(bridgeRequests.at(-1).body, {
      runtime_id: "rt1",
      op: "move",
      task_id: "T-2",
      to: "done",
    });
    assert.equal(moved.payload.status, "done");

    const assigned = await handleMethod(
      tenant,
      "tasks.update",
      { id: "T-2", assignedAgentId: null },
      "u2",
      noopSend,
    );
    assert.equal(assigned.ok, true);
    assert.deepEqual(bridgeRequests.at(-1).body, {
      runtime_id: "rt1",
      op: "update",
      task_id: "T-2",
      assignee: "none",
    });

    // Statuses with no CLI verb and fields with no CLI edit fail fast,
    // without a bridge round-trip.
    const before = bridgeRequests.length;
    const inProgress = await handleMethod(
      tenant,
      "tasks.update",
      { id: "T-2", status: "in_progress" },
      "u3",
      noopSend,
    );
    assert.equal(inProgress.ok, false);
    assert.equal(inProgress.error.code, "invalid_params");
    const titleEdit = await handleMethod(
      tenant,
      "tasks.update",
      { id: "T-2", title: "renamed" },
      "u4",
      noopSend,
    );
    assert.equal(titleEdit.ok, false);
    assert.match(titleEdit.error.message, /unsupported update field: title/);
    assert.equal(bridgeRequests.length, before);
  }));

test("tasks.update tolerates a null mutation echo", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userT", "orgT"));
    bridgeReply = () => ({ status: 200, payload: { ok: true, task: null } });
    const res = await handleMethod(
      tenant,
      "tasks.update",
      { id: "T-5", status: "blocked" },
      "u5",
      noopSend,
    );
    assert.equal(res.ok, true, "the mutation succeeded even if the read-back failed");
    assert.equal(res.payload.id, "T-5");
    assert.equal(res.payload.status, "blocked");
  }));

test("tasks.comment posts op=comment and validates its params", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userT", "orgT"));
    bridgeReply = () => ({ status: 200, payload: { ok: true } });
    const res = await handleMethod(
      tenant,
      "tasks.comment",
      { id: "T-2", body: "Looks good, ship it." },
      "cm1",
      noopSend,
    );
    assert.equal(res.ok, true);
    assert.deepEqual(res.payload, { ok: true });
    assert.deepEqual(bridgeRequests.at(-1).body, {
      runtime_id: "rt1",
      op: "comment",
      task_id: "T-2",
      body: "Looks good, ship it.",
    });

    // Missing id/body fail fast without a bridge round-trip.
    const before = bridgeRequests.length;
    const noId = await handleMethod(tenant, "tasks.comment", { body: "x" }, "cm2", noopSend);
    assert.equal(noId.ok, false);
    assert.equal(noId.error.code, "invalid_params");
    const noBody = await handleMethod(tenant, "tasks.comment", { id: "T-2" }, "cm3", noopSend);
    assert.equal(noBody.ok, false);
    assert.equal(noBody.error.code, "invalid_params");
    assert.equal(bridgeRequests.length, before);
  }));

test("tasks.comment surfaces bridge errors as error frames", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userT", "orgT"));
    bridgeReply = () => ({ status: 502, payload: { error: "no such task" } });
    const res = await handleMethod(
      tenant,
      "tasks.comment",
      { id: "T-404", body: "hello" },
      "cm4",
      noopSend,
    );
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "bridge_error");
    assert.equal(res.error.message, "no such task");
  }));

test("tasks.delete posts op=delete", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userT", "orgT"));
    bridgeReply = () => ({ status: 200, payload: { ok: true } });
    const res = await handleMethod(tenant, "tasks.delete", { id: "T-4" }, "d1", noopSend);
    assert.equal(res.ok, true);
    assert.deepEqual(res.payload, { ok: true, removed: true });
    assert.deepEqual(bridgeRequests.at(-1).body, {
      runtime_id: "rt1",
      op: "delete",
      task_id: "T-4",
    });
  }));

test("bridge errors surface as error frames, not silent successes", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userT", "orgT"));
    bridgeReply = () => ({ status: 404, payload: { error: "unknown runtime" } });
    const res = await handleMethod(tenant, "tasks.list", {}, "e1", noopSend);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "bridge_error");
    assert.equal(res.error.message, "unknown runtime");
  }));

test("status always advertises text-only Hub navigation and gates unified capabilities", async () => {
  const tenant = getTenant(claimsFor("userT", "orgT"));
  const off = await handleMethod(tenant, "status", {}, "s1", noopSend);
  assert.deepEqual(off.payload.caps, ["text-only-chat", "hub-navigation"]);
  await withUnified(async () => {
    const on = await handleMethod(tenant, "status", {}, "s2", noopSend);
    assert.deepEqual(on.payload.caps, ["text-only-chat", "hub-navigation", "tasks", "notifications", "activity", "hub-agents", "skills", "cron"]);
  });
});

// ---------------------------------------------------------------------------
// 7b. agents.list — office roster seeded from GET /v1/assignees (Task 3.1)
// ---------------------------------------------------------------------------

const bridgeAssignee = (overrides = {}) => ({
  runtimeId: "rt1",
  id: "default",
  name: "default",
  role: null,
  counts: {},
  ...overrides,
});

test("flag off: agents.list keeps the seed roster and never touches the bridge", async () => {
  const tenant = getTenant(claimsFor("userR", "orgR"));
  const before = bridgeRequests.length;
  const res = await handleMethod(tenant, "agents.list", {}, "al0", noopSend);
  assert.equal(res.ok, true);
  assert.equal(res.payload.defaultId, "default");
  assert.ok(res.payload.agents.some((a) => a.id === "default"));
  assert.equal(bridgeRequests.length, before, "flag off never touches the bridge");
});

test("unified: agents.list merges bridge agents over the tenant registry", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userR", "orgR"));
    const spawned = await handleMethod(tenant, "agents.create", { name: "Scout" }, "al1", noopSend);
    const spawnedId = spawned.payload.agentId;
    bridgeReply = () => ({
      status: 200,
      payload: {
        assignees: [
          bridgeAssignee(),
          bridgeAssignee({ id: "researcher", name: "researcher", role: "Research" }),
          bridgeAssignee({ id: "none", name: "none" }),
          bridgeAssignee({ id: null, name: "not a profile!" }),
        ],
      },
    });
    const res = await handleMethod(tenant, "agents.list", {}, "al2", noopSend);
    assert.equal(res.ok, true);

    const request = bridgeRequests.at(-1);
    assert.equal(request.method, "GET");
    assert.equal(request.url, "/v1/assignees?runtime_id=rt1");
    assert.equal(request.auth, "Bearer test-bridge-token");

    const byId = new Map(res.payload.agents.map((a) => [a.id, a]));
    assert.ok(byId.has("default"), "bridge default agent seeds a desk");
    assert.ok(byId.has("researcher"), "bridge specialist seeds a desk");
    assert.ok(byId.has(spawnedId), "spawned team agents still appear");
    assert.equal(
      byId.get("default").workspace,
      "office/userR/workspace-default",
      "the bridge's default profile replaces the hardcoded seed at the main desk",
    );
    assert.ok(!byId.has("none"), "the unassigned sentinel is not an agent");
    assert.equal(res.payload.agents.length, 3, "id-less entries seed nothing");

    assert.equal(res.payload.defaultId, "default");
    const researcher = byId.get("researcher");
    assert.equal(researcher.name, "researcher");
    assert.equal(researcher.role, "Research");
    assert.equal(researcher.workspace, "office/userR/workspace-researcher");
    assert.deepEqual(researcher.identity, { name: "researcher", emoji: "🤖" });
  }));

test("unified: agents.list falls back to the seed when the bridge is unreachable", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userR", "orgR"));
    bridgeReply = () => ({ status: 502, payload: { error: "bridge failure" } });
    const down = await handleMethod(tenant, "agents.list", {}, "al3", noopSend);
    assert.equal(down.ok, true);
    assert.equal(down.payload.defaultId, "default");
    assert.ok(down.payload.agents.some((a) => a.id === "default"));

    // A roster with nothing seedable (only the sentinel) also falls back.
    bridgeReply = () => ({
      status: 200,
      payload: { assignees: [bridgeAssignee({ id: "none", name: "none" })] },
    });
    const empty = await handleMethod(tenant, "agents.list", {}, "al4", noopSend);
    assert.equal(empty.payload.defaultId, "default");
    assert.ok(empty.payload.agents.some((a) => a.id === "default"));
  }));

// ---------------------------------------------------------------------------
// 7b. cron.* — runtime routines bridge proxy (OFFICE_UNIFIED=1)
// ---------------------------------------------------------------------------

const bridgeRoutine = (overrides = {}) => ({
  id: "daily-digest",
  name: "Daily digest",
  scheduleKind: "cron",
  scheduleDisplay: "0 9 * * *",
  enabled: true,
  deliveryTarget: "slack",
  nextRunAt: "2026-08-26T09:00:00+00:00",
  lastRunAt: "2026-08-25T09:00:00+00:00",
  lastRunOk: true,
  ...overrides,
});

test("flag off: cron list/add/remove/patch stay in-memory, cron.run is a loud error", async () => {
  const tenant = getTenant(claimsFor("userCr", "orgCr"));
  const before = bridgeRequests.length;
  const added = await handleMethod(tenant, "cron.add", { name: "tick" }, "cr1", noopSend);
  assert.equal(added.ok, true);
  const jobId = added.payload.id;
  assert.ok(jobId);
  const patched = await handleMethod(
    tenant, "cron.patch", { id: jobId, enabled: false }, "cr2", noopSend,
  );
  assert.equal(patched.payload.job.enabled, false);
  const listed = await handleMethod(tenant, "cron.list", {}, "cr3", noopSend);
  assert.ok(listed.payload.jobs.some((j) => j.id === jobId));
  // The fake "success 3 s later" simulation is deleted: without the runtime
  // bridge nothing can execute a playbook, and the adapter now says so.
  const ran = await handleMethod(tenant, "cron.run", { id: jobId }, "cr4", noopSend);
  assert.equal(ran.ok, false);
  assert.equal(ran.error.code, "method_not_supported");
  const removed = await handleMethod(tenant, "cron.remove", { id: jobId }, "cr5", noopSend);
  assert.equal(removed.payload.removed, true);
  assert.equal(bridgeRequests.length, before, "flag off never touches the bridge");
});

test("unified: cron.list maps runtime routines to office playbook cards", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userCr", "orgCr"));
    bridgeReply = () => ({
      status: 200,
      payload: {
        routines: [
          bridgeRoutine(),
          bridgeRoutine({
            id: "hourly-check",
            name: "",
            scheduleKind: "interval",
            scheduleDisplay: "1h",
            enabled: false,
            deliveryTarget: null,
            nextRunAt: null,
            lastRunAt: null,
            lastRunOk: null,
          }),
          bridgeRoutine({ id: "odd-interval", scheduleKind: "interval", scheduleDisplay: "3600" }),
          { not: "a routine" }, // malformed rows are dropped, not crashed on
        ],
        ops: { add: false, remove: false, patch: ["enabled"], run: false },
      },
    });
    const res = await handleMethod(tenant, "cron.list", {}, "cu1", noopSend);
    assert.equal(res.ok, true);
    const request = bridgeRequests.at(-1);
    assert.equal(request.method, "GET");
    assert.equal(request.url, "/v1/routines?runtime_id=rt1", "queries the tenant's token rt");
    assert.equal(request.auth, "Bearer test-bridge-token");
    assert.equal(res.payload.jobs.length, 3);
    const byId = Object.fromEntries(res.payload.jobs.map((j) => [j.id, j]));
    const digest = byId["daily-digest"];
    assert.equal(digest.name, "Daily digest");
    assert.deepEqual(digest.schedule, { kind: "cron", expr: "0 9 * * *" });
    assert.equal(digest.enabled, true);
    assert.equal(digest.description, "Delivers to slack");
    assert.equal(digest.state.lastStatus, "ok");
    assert.equal(digest.state.nextRunAtMs, Date.parse("2026-08-26T09:00:00+00:00"));
    assert.equal(digest.state.lastRunAtMs, Date.parse("2026-08-25T09:00:00+00:00"));
    assert.equal(digest.updatedAtMs, Date.parse("2026-08-25T09:00:00+00:00"));
    const hourly = byId["hourly-check"];
    assert.equal(hourly.name, "hourly-check", "a nameless routine falls back to its id");
    assert.deepEqual(hourly.schedule, { kind: "every", everyMs: 3600000 });
    assert.equal(hourly.enabled, false);
    assert.deepEqual(hourly.state, {}, "no run history means an empty state, not fakes");
    // A bare-number interval is ambiguous (s? ms?) — shown verbatim, never guessed.
    assert.deepEqual(byId["odd-interval"].schedule, { kind: "cron", expr: "3600" });

    const enabledOnly = await handleMethod(
      tenant, "cron.list", { includeDisabled: false }, "cu2", noopSend,
    );
    assert.deepEqual(
      enabledOnly.payload.jobs.map((j) => j.id),
      ["daily-digest", "odd-interval"],
    );
  }));

test("unified: cron.patch posts op=patch and echoes the mapped job", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userCr", "orgCr"));
    bridgeReply = () => ({
      status: 200,
      payload: { ok: true, routine: bridgeRoutine({ enabled: false }) },
    });
    const res = await handleMethod(
      tenant, "cron.patch", { id: "daily-digest", enabled: false }, "cp1", noopSend,
    );
    assert.equal(res.ok, true);
    const request = bridgeRequests.at(-1);
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/v1/routines");
    assert.deepEqual(request.body, {
      runtime_id: "rt1",
      op: "patch",
      routine_id: "daily-digest",
      enabled: false,
    });
    assert.equal(res.payload.ok, true);
    assert.equal(res.payload.job.id, "daily-digest");
    assert.equal(res.payload.job.enabled, false);
  }));

test("unified: cron.patch forwards unsupported fields for the bridge to reject", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userCr", "orgCr"));
    bridgeReply = () => ({
      status: 501,
      payload: { error: "unsupported patch field: name" },
    });
    const res = await handleMethod(
      tenant, "cron.patch", { id: "daily-digest", name: "renamed" }, "cp2", noopSend,
    );
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "bridge_error");
    assert.equal(res.error.message, "unsupported patch field: name");
    assert.equal(bridgeRequests.at(-1).body.name, "renamed");
  }));

test("unified: cron.add/remove/run proxy the bridge and surface its 501s", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userCr", "orgCr"));
    for (const [method, params, expectedOp] of [
      ["cron.add", { name: "tick" }, "add"],
      ["cron.remove", { id: "daily-digest" }, "remove"],
      ["cron.run", { id: "daily-digest" }, "run"],
    ]) {
      bridgeReply = () => ({
        status: 501,
        payload: { error: `cron ${expectedOp} has no runtime path` },
      });
      const res = await handleMethod(tenant, method, params, `co-${expectedOp}`, noopSend);
      assert.equal(res.ok, false, method);
      assert.equal(res.error.code, "bridge_error", method);
      assert.match(res.error.message, /has no runtime path/, method);
      const request = bridgeRequests.at(-1);
      assert.equal(request.url, "/v1/routines", method);
      assert.equal(request.body.op, expectedOp, method);
      assert.equal(request.body.runtime_id, "rt1", method);
    }
  }));

test("unified: cron.add translates the office schedule and payload into the cron grammar", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userCa", "orgCa"));
    bridgeReply = () => ({
      status: 200,
      payload: { ok: true, routine: { id: "job-9", name: "Digest", scheduleKind: "interval", scheduleDisplay: "every 2h", enabled: true } },
    });
    const res = await handleMethod(
      tenant, "cron.add",
      { name: "Digest", schedule: { kind: "every", everyMs: 2 * 3600 * 1000 }, payload: { kind: "systemEvent", text: "Summarize inbox" } },
      "ca1", noopSend,
    );
    assert.equal(res.ok, true);
    assert.equal(res.payload.id, "job-9");
    const request = bridgeRequests.at(-1);
    assert.equal(request.body.op, "add");
    assert.equal(request.body.schedule, "every 2h");
    assert.equal(request.body.prompt, "Summarize inbox");
    assert.equal(request.body.name, "Digest");
  }));

test("unified: skills.search asks the worker's Skills Hub search and echoes normalized rows", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userSs", "orgSs"));
    bridgeReply = () => ({ status: 200, payload: { query: "calendar", results: [{ name: "calendar", identifier: "calendar-skill", source: "clawhub", trustLevel: "community", description: "d" }] } });
    const res = await handleMethod(tenant, "skills.search", { query: "calendar", limit: 5 }, "ss1", noopSend);
    assert.equal(res.ok, true);
    assert.equal(res.payload.results[0].identifier, "calendar-skill");
    assert.equal(bridgeRequests.at(-1).url, "/v1/skills/search?runtime_id=rt1&q=calendar&source=all&limit=5");
    const empty = await handleMethod(tenant, "skills.search", { query: "   " }, "ss2", noopSend);
    assert.deepEqual(empty.payload, { query: "", results: [] });
  }));

test("unified: agents.files reads and writes the profile's real files through the bridge", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userAf", "orgAf"));
    bridgeReply = () => ({ status: 200, payload: { profile: "researcher", name: "SOUL.md", missing: false, content: "# Soul" } });
    const got = await handleMethod(tenant, "agents.files.get", { agentId: "researcher", name: "SOUL.md" }, "af1", noopSend);
    assert.equal(got.ok, true);
    assert.deepEqual(got.payload.file, { content: "# Soul" });
    assert.equal(bridgeRequests.at(-1).url, "/v1/agent-files?runtime_id=rt1&profile=researcher&name=SOUL.md");

    bridgeReply = () => ({ status: 200, payload: { ok: true, bytes: 8 } });
    const set = await handleMethod(tenant, "agents.files.set", { agentId: "researcher", name: "USER.md", content: "# Marlon" }, "af2", noopSend);
    assert.equal(set.ok, true);
    const request = bridgeRequests.at(-1);
    assert.equal(request.url, "/v1/agent-files");
    assert.deepEqual(request.body, { runtime_id: "rt1", profile: "researcher", name: "USER.md", content: "# Marlon" });

    // Claw3D-era files Hermes never reads: missing on read, rejected on write,
    // and never sent to the bridge.
    const before = bridgeRequests.length;
    const identity = await handleMethod(tenant, "agents.files.get", { agentId: "researcher", name: "IDENTITY.md" }, "af3", noopSend);
    assert.deepEqual(identity.payload.file, { missing: true });
    const rejected = await handleMethod(tenant, "agents.files.set", { agentId: "researcher", name: "TOOLS.md", content: "x" }, "af4", noopSend);
    assert.equal(rejected.ok, false);
    assert.equal(bridgeRequests.length, before);
  }));

// ---------------------------------------------------------------------------
// 7c. usage.cost — hub usage rollups over the bridge (OFFICE_UNIFIED=1)
// ---------------------------------------------------------------------------

const bridgeUsageDay = (overrides = {}) => ({
  day: "2026-08-24",
  requests: 6,
  promptTokens: 1500,
  completionTokens: 300,
  unmeteredRequests: 1,
  estCostUsd: 0.3,
  ...overrides,
});

const isoDaysAgo = (days) => new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);

test("flag off: usage.cost keeps the permissive {} default off the bridge", async () => {
  const tenant = getTenant(claimsFor("userU", "orgU"));
  const before = bridgeRequests.length;
  const res = await handleMethod(tenant, "usage.cost", { startDate: "2026-08-01" }, "u0", noopSend);
  assert.equal(res.ok, true);
  assert.deepEqual(res.payload, {}, "the analytics hook reads {} as no cost data");
  assert.equal(bridgeRequests.length, before, "flag off never touches the bridge");
});

test("unified: usage.cost maps bridge days to the CostDailyRow shape", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userU", "orgU"));
    bridgeReply = () => ({
      status: 200,
      payload: {
        days: [
          bridgeUsageDay(),
          bridgeUsageDay({
            day: "2026-08-25",
            requests: 3,
            promptTokens: 0,
            completionTokens: 0,
            unmeteredRequests: 3,
            estCostUsd: null, // unpriced day — charted as 0, never invented
          }),
          { not: "a day" }, // malformed rows are dropped, not crashed on
        ],
      },
    });
    const res = await handleMethod(tenant, "usage.cost", {}, "u1", noopSend);
    assert.equal(res.ok, true);
    const request = bridgeRequests.at(-1);
    assert.equal(request.method, "GET");
    assert.equal(
      request.url,
      "/v1/usage?runtime_id=rt1&days=30",
      "no startDate means the default 30-day window on the tenant's token rt",
    );
    assert.equal(request.auth, "Bearer test-bridge-token");
    assert.equal(res.payload.daily.length, 2);
    assert.deepEqual(res.payload.daily[0], {
      date: "2026-08-24",
      input: 1500,
      output: 300,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 1800,
      inputCost: 0,
      outputCost: 0,
      cacheReadCost: 0,
      cacheWriteCost: 0,
      totalCost: 0.3,
    });
    assert.equal(res.payload.daily[1].totalCost, 0);
    assert.equal(res.payload.daily[1].totalTokens, 0);
  }));

test("unified: usage.cost sizes the bridge window from startDate and trims to the range", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userU", "orgU"));
    const startDate = isoDaysAgo(6);
    const endDate = isoDaysAgo(1);
    bridgeReply = () => ({
      status: 200,
      payload: {
        days: [
          bridgeUsageDay({ day: isoDaysAgo(8) }), // before the asked range
          bridgeUsageDay({ day: isoDaysAgo(3) }),
          bridgeUsageDay({ day: isoDaysAgo(0) }), // after endDate
        ],
      },
    });
    const res = await handleMethod(tenant, "usage.cost", { startDate, endDate }, "u2", noopSend);
    assert.equal(res.ok, true);
    assert.equal(
      bridgeRequests.at(-1).url,
      "/v1/usage?runtime_id=rt1&days=7",
      "the window reaches back to startDate",
    );
    assert.deepEqual(res.payload.daily.map((row) => row.date), [isoDaysAgo(3)]);
  }));

test("unified: usage.cost bridge errors surface as error frames", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userU", "orgU"));
    bridgeReply = () => ({ status: 503, payload: { error: "usage not configured" } });
    const res = await handleMethod(tenant, "usage.cost", {}, "u3", noopSend);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "bridge_error");
    assert.equal(res.error.message, "usage not configured");
  }));

// ---------------------------------------------------------------------------
// 7d. notifications.* — the hub bell's feed over the bridge (OFFICE_UNIFIED=1)
// ---------------------------------------------------------------------------

const bridgeNotification = (overrides = {}) => ({
  id: "n-1",
  eventKind: "task_blocked_needs_input",
  title: "Deploy is blocked",
  body: "Needs a credential.",
  hubLink: "/tasks",
  status: "sent",
  errorCode: null,
  readAt: null,
  createdAt: "2026-08-25T10:00:00+00:00",
  ...overrides,
});

test("flag off: notifications.* keep the permissive {} default off the bridge", async () => {
  const tenant = getTenant(claimsFor("userN", "orgN"));
  const before = bridgeRequests.length;
  for (const method of ["notifications.list", "notifications.markAllRead"]) {
    const res = await handleMethod(tenant, method, {}, "n0", noopSend);
    assert.equal(res.ok, true);
    assert.deepEqual(res.payload, {});
  }
  assert.equal(bridgeRequests.length, before, "flag off never touches the bridge");
});

test("unified: notifications.list queries the tenant's org/uid and passes rows through", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userN", "orgN"));
    bridgeReply = () => ({
      status: 200,
      payload: {
        notifications: [
          bridgeNotification(),
          bridgeNotification({ id: "n-2", readAt: "2026-08-25T11:00:00+00:00" }),
          { not: "a row" }, // malformed rows are dropped, not crashed on
        ],
        unread: 1,
      },
    });
    const res = await handleMethod(tenant, "notifications.list", {}, "n1", noopSend);
    assert.equal(res.ok, true);
    const request = bridgeRequests.at(-1);
    assert.equal(request.method, "GET");
    assert.equal(
      request.url,
      "/v1/notifications?org=orgN&user=userN&limit=30",
      "the tenant identity scopes the read, capped at the bell's 30",
    );
    assert.equal(request.auth, "Bearer test-bridge-token");
    assert.equal(res.payload.unread, 1);
    assert.equal(res.payload.notifications.length, 2);
    assert.deepEqual(res.payload.notifications[0], bridgeNotification());
    assert.equal(res.payload.notifications[1].readAt, "2026-08-25T11:00:00+00:00");
  }));

test("unified: notifications.markAllRead posts the mark_all_read action", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userN", "orgN"));
    bridgeReply = () => ({ status: 200, payload: { ok: true, marked: 3 } });
    const res = await handleMethod(tenant, "notifications.markAllRead", {}, "n2", noopSend);
    assert.equal(res.ok, true);
    assert.deepEqual(res.payload, { ok: true, marked: 3 });
    const request = bridgeRequests.at(-1);
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/v1/notifications");
    assert.deepEqual(request.body, { org: "orgN", user: "userN", action: "mark_all_read" });
  }));

test("unified: notifications bridge errors surface as error frames", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userN", "orgN"));
    bridgeReply = () => ({ status: 503, payload: { error: "notifications not configured" } });
    const list = await handleMethod(tenant, "notifications.list", {}, "n3", noopSend);
    assert.equal(list.ok, false);
    assert.equal(list.error.code, "bridge_error");
    assert.equal(list.error.message, "notifications not configured");
    const mark = await handleMethod(tenant, "notifications.markAllRead", {}, "n4", noopSend);
    assert.equal(mark.ok, false);
    assert.equal(mark.error.code, "bridge_error");
  }));

// ---------------------------------------------------------------------------
// 7d-bis. Realtime nudges — successful mutations broadcast changed frames to
// every socket of the same tenant (OFFICE_UNIFIED=1)
// ---------------------------------------------------------------------------

// Two stub clients on one tenant plus a bystander tenant: the second socket
// (which did not send the request) must receive the frame, the other tenant
// must not.
function withTenantSockets(tenant, other, fn) {
  const secondSocket = [];
  const otherTenantEvents = [];
  const fnSecond = (frame) => secondSocket.push(frame);
  const fnOther = (frame) => otherTenantEvents.push(frame);
  tenant.sendEventFns.add(fnSecond);
  other.sendEventFns.add(fnOther);
  return Promise.resolve(fn({ secondSocket, otherTenantEvents })).finally(() => {
    tenant.sendEventFns.delete(fnSecond);
    other.sendEventFns.delete(fnOther);
  });
}

const changedFrames = (frames, event) =>
  frames.filter((f) => f.type === "event" && f.event === event);

test("unified: board mutations broadcast a tasks changed frame tenant-wide", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userEv", "orgEv"));
    const other = getTenant(claimsFor("userEv2", "orgEv2"));
    await withTenantSockets(tenant, other, async ({ secondSocket, otherTenantEvents }) => {
      // The first socket is the one sending the requests.
      const firstSocket = [];
      const fnFirst = (frame) => firstSocket.push(frame);
      tenant.sendEventFns.add(fnFirst);
      try {
        bridgeReply = () => ({
          status: 200,
          payload: { ok: true, task: bridgeBoardTask({ id: "T-EV" }) },
        });
        const created = await handleMethod(tenant, "tasks.create", { title: "Nudge" }, "ev1", fnFirst);
        assert.equal(created.ok, true);
        const frame = changedFrames(secondSocket, "tasks")[0];
        assert.ok(frame, "the second stub client receives the frame");
        assert.deepEqual(frame.payload, { kind: "changed" });
        assert.equal(changedFrames(firstSocket, "tasks").length, 1, "the sender's socket gets it too");
        assert.equal(otherTenantEvents.length, 0, "other tenants receive nothing");

        secondSocket.length = 0;
        const moved = await handleMethod(
          tenant,
          "tasks.update",
          { id: "T-EV", status: "done" },
          "ev2",
          fnFirst,
        );
        assert.equal(moved.ok, true);
        assert.equal(changedFrames(secondSocket, "tasks").length, 1, "update broadcasts");

        secondSocket.length = 0;
        bridgeReply = () => ({ status: 200, payload: { ok: true } });
        const commented = await handleMethod(
          tenant,
          "tasks.comment",
          { id: "T-EV", body: "On it." },
          "ev2b",
          fnFirst,
        );
        assert.equal(commented.ok, true);
        assert.equal(changedFrames(secondSocket, "tasks").length, 1, "comment broadcasts");

        secondSocket.length = 0;
        const removed = await handleMethod(tenant, "tasks.delete", { id: "T-EV" }, "ev3", fnFirst);
        assert.equal(removed.ok, true);
        assert.equal(changedFrames(secondSocket, "tasks").length, 1, "delete broadcasts");
      } finally {
        tenant.sendEventFns.delete(fnFirst);
      }
    });
  }));

test("unified: markAllRead broadcasts a notifications changed frame tenant-wide", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userEv", "orgEv"));
    const other = getTenant(claimsFor("userEv2", "orgEv2"));
    await withTenantSockets(tenant, other, async ({ secondSocket, otherTenantEvents }) => {
      bridgeReply = () => ({ status: 200, payload: { ok: true, marked: 2 } });
      const res = await handleMethod(tenant, "notifications.markAllRead", {}, "ev4", noopSend);
      assert.equal(res.ok, true);
      const frame = changedFrames(secondSocket, "notifications")[0];
      assert.ok(frame, "the second stub client receives the frame");
      assert.deepEqual(frame.payload, { kind: "changed" });
      assert.equal(otherTenantEvents.length, 0, "other tenants receive nothing");
    });
  }));

test("unified: failed mutations broadcast nothing", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userEv", "orgEv"));
    const other = getTenant(claimsFor("userEv2", "orgEv2"));
    await withTenantSockets(tenant, other, async ({ secondSocket }) => {
      bridgeReply = () => ({ status: 502, payload: { error: "bridge down" } });
      for (const [method, params] of [
        ["tasks.create", { title: "x" }],
        ["tasks.update", { id: "T-EV", status: "done" }],
        ["tasks.delete", { id: "T-EV" }],
        ["notifications.markAllRead", {}],
      ]) {
        const res = await handleMethod(tenant, method, params, "ev5", noopSend);
        assert.equal(res.ok, false, `${method} fails`);
      }
      assert.equal(secondSocket.length, 0, "no frame rides a failed mutation");
    });
  }));

test("flag off: mutations broadcast nothing", async () => {
  const tenant = getTenant(claimsFor("userEv", "orgEv"));
  const other = getTenant(claimsFor("userEv2", "orgEv2"));
  await withTenantSockets(tenant, other, async ({ secondSocket }) => {
    for (const [method, params] of [
      ["tasks.create", { title: "x" }],
      ["notifications.markAllRead", {}],
    ]) {
      await handleMethod(tenant, method, params, "ev6", noopSend);
    }
    assert.equal(secondSocket.length, 0, "flag off never emits changed frames");
  });
});

// ---------------------------------------------------------------------------
// 7e. activity.list — durable run history over the bridge (OFFICE_UNIFIED=1)
// ---------------------------------------------------------------------------

const bridgeActivityRow = (overrides = {}) => ({
  id: "t_fix#3",
  taskId: "t_fix",
  runRef: 3,
  title: "Fix the build",
  assignee: "researcher",
  status: "completed",
  outcome: "ok",
  error: null,
  startedAt: "2026-08-25T10:00:00+00:00",
  finishedAt: "2026-08-25T10:05:00+00:00",
  sessionId: "agent:researcher:main",
  ...overrides,
});

test("flag off: activity.list keeps the permissive {} default off the bridge", async () => {
  const tenant = getTenant(claimsFor("userA", "orgA"));
  const before = bridgeRequests.length;
  const res = await handleMethod(tenant, "activity.list", {}, "a0", noopSend);
  assert.equal(res.ok, true);
  assert.deepEqual(res.payload, {});
  assert.equal(bridgeRequests.length, before, "flag off never touches the bridge");
});

test("unified: activity.list queries the tenant runtime and passes rows through", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userA", "orgA"));
    bridgeReply = () => ({
      status: 200,
      payload: {
        activity: [
          bridgeActivityRow(),
          bridgeActivityRow({
            id: "t_run",
            taskId: "t_run",
            runRef: null,
            status: "running",
            outcome: null,
            finishedAt: null,
            sessionId: null,
          }),
          { not: "a row" }, // malformed rows are dropped, not crashed on
          bridgeActivityRow({ title: null }), // a title-less row is not renderable
        ],
      },
    });
    const res = await handleMethod(tenant, "activity.list", {}, "a1", noopSend);
    assert.equal(res.ok, true);
    const request = bridgeRequests.at(-1);
    assert.equal(request.method, "GET");
    assert.equal(request.url, "/v1/activity?runtime_id=rt1&limit=50");
    assert.equal(request.auth, "Bearer test-bridge-token");
    assert.equal(res.payload.activity.length, 2);
    assert.deepEqual(res.payload.activity[0], bridgeActivityRow());
    assert.equal(res.payload.activity[1].outcome, null);
    assert.equal(res.payload.activity[1].runRef, null);
  }));

test("unified: activity bridge errors surface as error frames", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userA", "orgA"));
    bridgeReply = () => ({ status: 502, payload: { error: "bridge failure" } });
    const res = await handleMethod(tenant, "activity.list", {}, "a2", noopSend);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "bridge_error");
    assert.equal(res.error.message, "bridge failure");
  }));

// ---------------------------------------------------------------------------
// 7f. skills.status — runtime skill inventory via GET /v1/skills
// ---------------------------------------------------------------------------

const bridgeSkillRow = (overrides = {}) => ({
  key: "composio",
  name: "composio",
  description: "Connected-app actions.",
  enabled: true,
  source: "hub",
  ...overrides,
});

test("flag off: skills.status stays the empty stub off the bridge", async () => {
  const tenant = getTenant(claimsFor("userS", "orgS"));
  const before = bridgeRequests.length;
  const res = await handleMethod(tenant, "skills.status", {}, "sk0", noopSend);
  assert.equal(res.ok, true);
  assert.deepEqual(res.payload, { skills: [] });
  assert.equal(bridgeRequests.length, before, "flag off never touches the bridge");
});

test("unified: skills.status maps the runtime inventory to status entries", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userS", "orgS"));
    bridgeReply = () => ({
      status: 200,
      payload: {
        skills: [
          bridgeSkillRow(),
          bridgeSkillRow({ key: "kanban", name: "kanban", description: null, enabled: false, source: "builtin" }),
          bridgeSkillRow({ key: "", name: "meeting-notes", source: "" }),
          { not: "a skill" }, // malformed rows are dropped, not crashed on
          bridgeSkillRow({ name: "   " }), // a nameless row is not renderable
        ],
      },
    });
    const res = await handleMethod(tenant, "skills.status", {}, "sk1", noopSend);
    assert.equal(res.ok, true);
    const request = bridgeRequests.at(-1);
    assert.equal(request.method, "GET");
    assert.equal(request.url, "/v1/skills?runtime_id=rt1");
    assert.equal(request.auth, "Bearer test-bridge-token");
    // No workspace paths exist hub-side; empty strings keep the client's
    // workspace-recovery heuristics inert.
    assert.equal(res.payload.workspaceDir, "");
    assert.equal(res.payload.managedSkillsDir, "");
    assert.equal(res.payload.skills.length, 3);
    const [composio, kanban, notes] = res.payload.skills;
    assert.equal(composio.name, "composio");
    assert.equal(composio.skillKey, "composio");
    assert.equal(composio.description, "Connected-app actions.");
    assert.equal(composio.source, "hub");
    assert.equal(composio.bundled, false);
    assert.equal(composio.disabled, false);
    assert.equal(composio.eligible, true);
    assert.deepEqual(composio.missing, { bins: [], anyBins: [], env: [], config: [], os: [] });
    assert.deepEqual(composio.install, [], "no gateway install options for runtime skills");
    assert.equal(kanban.disabled, true, "enabled:false maps to disabled");
    assert.equal(kanban.bundled, true, "builtin source maps to bundled");
    assert.equal(kanban.description, "", "null description becomes an empty string");
    assert.equal(notes.skillKey, "meeting-notes", "empty key falls back to the name");
    assert.equal(notes.source, "local", "blank source falls back to local");
  }));

test("unified: skills.status bridge errors surface as error frames", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("userS", "orgS"));
    bridgeReply = () => ({ status: 502, payload: { error: "bridge failure" } });
    const res = await handleMethod(tenant, "skills.status", {}, "sk2", noopSend);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "bridge_error");
    assert.equal(res.error.message, "bridge failure");
  }));

// ---------------------------------------------------------------------------
// 8. chat.* — runtime sessions API (OFFICE_UNIFIED=1)
// ---------------------------------------------------------------------------

// Stub runtime container: serves /api/sessions* and /v1/runs/*/stop the way
// the patched hermes-agent api_server does, recording every request. Each test
// swaps `runtimeHandle` for its scripted behavior.
const runtimeRequests = [];
let runtimeHandle = (record, res) => {
  const out = JSON.stringify({ detail: "not scripted" });
  res.writeHead(404, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(out) });
  res.end(out);
};
const runtimeServer = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = null;
    }
    const record = { method: req.method, url: req.url, headers: req.headers, body };
    runtimeRequests.push(record);
    runtimeHandle(record, res);
  });
});
await new Promise((resolve) => runtimeServer.listen(0, "127.0.0.1", resolve));
runtimeServer.unref();
const runtimeTargetFor = () => ({
  baseUrl: `http://127.0.0.1:${runtimeServer.address().port}`,
  apiKey: "rk",
});

function jsonReply(res, status, payload) {
  const out = JSON.stringify(payload);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(out) });
  res.end(out);
}

function sseHead(res, runId) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "X-Hermes-Session-Id": "ignored-by-adapter",
    "X-Hermes-Run-Control": "session-chat-v1",
    "X-Hermes-Run-Id": runId,
  });
}

const officeHash = (org, uid) =>
  crypto.createHash("sha256").update(`${org}:${uid}`).digest("hex").slice(0, 12);

async function waitFor(predicate, timeoutMs = 5000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await sleep(20);
  }
}

test("identity hash and office session id match the pinned cross-side vector", () => {
  // Pinned with lib/hermes/runtime-client.ts identityPrefix() (12-hex hash) —
  // the same vector is committed hub-side so drift on either side fails CI.
  const org = "7f0f4a5e-2f6a-4b3e-9c1d-8a2b3c4d5e6f";
  const uid = "0d9e8f7a-6b5c-4d3e-2f1a-0b9c8d7e6f5a";
  assert.equal(_internal.identityHash(org, uid), "7cb7adc718d9");
  assert.equal(
    _internal.officeSessionId({ mode: "company", org, uid }, "default"),
    "hub_company_7cb7adc718d9_office-default",
  );
  assert.equal(
    _internal.officeSessionId({ mode: "personal", org, uid }, "researcher-a1b2c3"),
    "hub_personal_7cb7adc718d9_office-researcher-a1b2c3",
  );
});

test("runtimeSessionTitle mirrors the hub's unique-title suffix scheme", () => {
  const sessionId = "hub_company_7cb7adc718d9_office-default";
  const suffix = ` · ${sessionId.slice(-12)}`;
  assert.equal(_internal.runtimeSessionTitle("  hello   world  ", sessionId), `hello world${suffix}`);
  assert.equal(_internal.runtimeSessionTitle("", sessionId), `Conversation${suffix}`);
  const long = _internal.runtimeSessionTitle("x".repeat(200), sessionId);
  assert.equal(long.length, 72);
  assert.ok(long.endsWith(suffix));
});

test("token mode claim selects the workspace mode, defaulting to company", () => {
  const personal = getTenant(claimsFor("modeP", "orgMode"));
  assert.equal(personal.mode, "personal");
  const bare = { v: 1, uid: "modeC", org: "orgMode", rt: "rt1", exp: Math.floor(Date.now() / 1000) + 300 };
  assert.equal(getTenant(bare).mode, "company");
});

test("unified chat.send rides the sessions API and maps SSE onto chat frames", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("chatU1", "orgChat"));
    tenant.target = runtimeTargetFor();
    const sessionId = `hub_personal_${officeHash("orgChat", "chatU1")}_office-default`;
    runtimeHandle = (record, res) => {
      if (record.method === "POST" && record.url === "/api/sessions") {
        jsonReply(res, 200, { ok: true });
        return;
      }
      if (record.method === "POST" && record.url === `/api/sessions/${encodeURIComponent(sessionId)}/chat/stream`) {
        sseHead(res, "run_ab12cd34");
        res.write("event: run.started\ndata: {}\n\n");
        res.write(": keepalive\n\n");
        res.write('event: message.started\ndata: {"message":{"id":"m1","role":"assistant"}}\n\n');
        res.write('event: assistant.delta\ndata: {"message_id":"m1","delta":"Hel"}\n\n');
        res.write('event: tool.progress\ndata: {"message_id":"m1","tool_name":"exec","delta":"$ ls"}\n\n');
        res.write('event: assistant.delta\ndata: {"message_id":"m1","delta":"lo"}\n\n');
        res.write(`event: assistant.completed\ndata: {"session_id":"${sessionId}","message_id":"m1","content":"Hello","partial":false,"interrupted":false}\n\n`);
        res.write("event: run.completed\ndata: {}\n\n");
        res.write("event: done\ndata: {}\n\n");
        res.end();
        return;
      }
      jsonReply(res, 404, { detail: "not found" });
    };

    const events = [];
    const sent = await handleMethod(
      tenant,
      "chat.send",
      { sessionKey: "agent:default:main", message: "Hello there" },
      "uc1",
      (frame) => events.push(frame),
    );
    assert.equal(sent.ok, true);
    assert.equal(sent.payload.status, "started");
    const wait = await handleMethod(
      tenant,
      "agent.wait",
      { runId: sent.payload.runId, timeoutMs: 5000 },
      "uc2",
      noopSend,
    );
    assert.equal(wait.payload.status, "done");

    const create = runtimeRequests.find((r) => r.url === "/api/sessions");
    assert.ok(create, "session create posted");
    assert.equal(create.body.id, sessionId, "externally-chosen office session id");
    assert.equal(create.body.source, "dashboard", "source stamp keeps it in Ask Stack");
    assert.ok(create.body.title.startsWith("Hello there"));
    assert.ok(create.body.title.endsWith(` · ${sessionId.slice(-12)}`), "unique-title suffix");
    assert.equal(create.body.model, undefined, "v1 leaves the model to the runtime default");
    assert.equal(create.headers.authorization, "Bearer rk");

    const stream = runtimeRequests.find((r) => r.url.endsWith("/chat/stream"));
    assert.ok(stream, "stream posted");
    assert.equal(stream.url, `/api/sessions/${encodeURIComponent(sessionId)}/chat/stream`);
    assert.equal(stream.headers.accept, "text/event-stream");
    assert.equal(stream.headers["x-hermes-session-key"], "chatU1:personal");
    assert.deepEqual(stream.body, { message: "Hello there" }, "orchestrator sends no instructions");

    const deltas = events
      .filter((f) => f.event === "chat" && f.payload.state === "delta")
      .map((f) => f.payload.message.content);
    assert.deepEqual(deltas, ["Hel", "Hello"], "office deltas carry cumulative content");
    const final = events.find((f) => f.event === "chat" && f.payload.state === "final");
    assert.ok(final, "final frame emitted");
    assert.equal(final.payload.message.content, "Hello");
    assert.equal(final.payload.stopReason, "end_turn");
    assert.ok(events.some((f) => f.event === "presence"), "presence frame follows the final");

    assert.deepEqual(
      tenant.history.get("agent:default:main") ?? [],
      [],
      "unified turns never write tenant.history",
    );
  }));

test("unified chat.send survives the 409 create when the session already exists", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("chatU2", "orgChat"));
    tenant.target = runtimeTargetFor();
    const sessionId = `hub_personal_${officeHash("orgChat", "chatU2")}_office-default`;
    const messagesPath = `/api/sessions/${encodeURIComponent(sessionId)}/messages`;
    runtimeHandle = (record, res) => {
      if (record.method === "POST" && record.url === "/api/sessions") {
        jsonReply(res, 409, { detail: "session exists" });
        return;
      }
      if (record.method === "GET" && record.url === messagesPath) {
        jsonReply(res, 200, { data: [] });
        return;
      }
      if (record.method === "POST" && record.url.endsWith("/chat/stream")) {
        sseHead(res, "run_11aa22bb");
        res.write('event: assistant.completed\ndata: {"content":"ok","partial":false}\n\n');
        res.write("event: done\ndata: {}\n\n");
        res.end();
        return;
      }
      jsonReply(res, 404, { detail: "not found" });
    };
    const events = [];
    const sent = await handleMethod(
      tenant,
      "chat.send",
      { sessionKey: "agent:default:main", message: "again" },
      "uc3",
      (frame) => events.push(frame),
    );
    await handleMethod(tenant, "agent.wait", { runId: sent.payload.runId, timeoutMs: 5000 }, "uc4", noopSend);
    assert.ok(
      runtimeRequests.some((r) => r.method === "GET" && r.url === messagesPath),
      "409 is disambiguated by probing the session's messages",
    );
    const final = events.find((f) => f.event === "chat" && f.payload.state === "final");
    assert.ok(final, "existing-id 409 still streams");
    assert.equal(final.payload.message.content, "ok");
  }));

test("unified chat.send sends spawned-agent personas as ephemeral instructions", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("chatU3", "orgChat"));
    tenant.target = runtimeTargetFor();
    tenant.registry.set("researcher-abc123", {
      id: "researcher-abc123",
      name: "Researcher",
      workspace: "office/chatU3/workspace-researcher",
      role: "Research",
      systemPrompt: "You are Researcher, a research specialist agent.",
      settings: { wipe: false, continuity: true, model: "hermes" },
    });
    runtimeHandle = (record, res) => {
      if (record.method === "POST" && record.url === "/api/sessions") {
        jsonReply(res, 200, { ok: true });
        return;
      }
      if (record.method === "POST" && record.url.endsWith("/chat/stream")) {
        sseHead(res, "run_33cc44dd");
        res.write('event: assistant.completed\ndata: {"content":"done","partial":false}\n\n');
        res.write("event: done\ndata: {}\n\n");
        res.end();
        return;
      }
      jsonReply(res, 404, { detail: "not found" });
    };
    const sent = await handleMethod(
      tenant,
      "chat.send",
      { sessionKey: "agent:researcher-abc123:main", message: "dig in" },
      "uc5",
      noopSend,
    );
    await handleMethod(tenant, "agent.wait", { runId: sent.payload.runId, timeoutMs: 5000 }, "uc6", noopSend);
    const sessionId = `hub_personal_${officeHash("orgChat", "chatU3")}_office-researcher-abc123`;
    const stream = runtimeRequests.find(
      (r) => r.url === `/api/sessions/${encodeURIComponent(sessionId)}/chat/stream`,
    );
    assert.ok(stream, "each office agent streams into its own session");
    assert.equal(stream.body.instructions, "You are Researcher, a research specialist agent.");
    assert.equal(stream.body.message, "dig in");
  }));

test("unified chat.send surfaces runtime stream errors as error frames", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("chatU4", "orgChat"));
    tenant.target = runtimeTargetFor();
    runtimeHandle = (record, res) => {
      if (record.method === "POST" && record.url === "/api/sessions") {
        jsonReply(res, 200, { ok: true });
        return;
      }
      if (record.method === "POST" && record.url.endsWith("/chat/stream")) {
        sseHead(res, "run_55ee66ff");
        res.write('event: assistant.delta\ndata: {"delta":"par"}\n\n');
        res.write('event: error\ndata: {"message":"model exploded"}\n\n');
        res.write('event: run.failed\ndata: {"error":"model exploded"}\n\n');
        res.end();
        return;
      }
      jsonReply(res, 404, { detail: "not found" });
    };
    const events = [];
    const sent = await handleMethod(
      tenant,
      "chat.send",
      { sessionKey: "agent:default:main", message: "boom" },
      "uc7",
      (frame) => events.push(frame),
    );
    await handleMethod(tenant, "agent.wait", { runId: sent.payload.runId, timeoutMs: 5000 }, "uc8", noopSend);
    const errorFrame = events.find((f) => f.event === "chat" && f.payload.state === "error");
    assert.ok(errorFrame, "stream failure is loud");
    assert.equal(errorFrame.payload.errorMessage, "model exploded");
    assert.ok(!events.some((f) => f.event === "chat" && f.payload.state === "final"));
  }));

test("unified chat.send forwards runtime tool events as agent tool-stream frames", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("chatT1", "orgChat"));
    tenant.target = runtimeTargetFor();
    const sessionId = `hub_personal_${officeHash("orgChat", "chatT1")}_office-default`;
    runtimeHandle = (record, res) => {
      if (record.method === "POST" && record.url === "/api/sessions") {
        jsonReply(res, 200, { ok: true });
        return;
      }
      if (record.method === "POST" && record.url === `/api/sessions/${encodeURIComponent(sessionId)}/chat/stream`) {
        sseHead(res, "run_t00l1234");
        res.write('event: tool.started\ndata: {"tool_name":"browser_navigate","tool_call_id":"call-1","arguments":{"url":"https://example.com/pricing"}}\n\n');
        res.write('event: tool.progress\ndata: {"tool_name":"browser_navigate","tool_call_id":"call-1","delta":"loading"}\n\n');
        // The reasoning pseudo-tool must never surface as tool activity.
        res.write('event: tool.progress\ndata: {"tool_name":"_thinking","delta":"pondering"}\n\n');
        res.write('event: tool.completed\ndata: {"tool_name":"browser_navigate","tool_call_id":"call-1","result":"200 OK"}\n\n');
        res.write('event: tool.failed\ndata: {"tool_name":"exec","error":"exit 1"}\n\n');
        res.write(`event: assistant.completed\ndata: {"session_id":"${sessionId}","message_id":"m1","content":"Checked the page","partial":false,"interrupted":false}\n\n`);
        res.write("event: done\ndata: {}\n\n");
        res.end();
        return;
      }
      jsonReply(res, 404, { detail: "not found" });
    };

    const events = [];
    const sent = await handleMethod(
      tenant,
      "chat.send",
      { sessionKey: "agent:default:main", message: "check the pricing page" },
      "ut1",
      (frame) => events.push(frame),
    );
    await handleMethod(tenant, "agent.wait", { runId: sent.payload.runId, timeoutMs: 5000 }, "ut2", noopSend);

    const toolFrames = events.filter((f) => f.event === "agent");
    assert.equal(toolFrames.length, 4, "the _thinking progress frame is filtered out");
    for (const frame of toolFrames) {
      assert.equal(frame.type, "event");
      assert.equal(frame.payload.runId, sent.payload.runId, "tool frames share the chat run id");
      assert.equal(frame.payload.sessionKey, "agent:default:main");
      assert.equal(frame.payload.stream, "tool");
      assert.equal(typeof frame.seq, "number");
    }
    assert.deepEqual(toolFrames[0].payload.data, {
      phase: "start",
      name: "browser_navigate",
      toolCallId: "call-1",
      arguments: { url: "https://example.com/pricing" },
    });
    assert.deepEqual(toolFrames[1].payload.data, {
      phase: "progress",
      name: "browser_navigate",
      toolCallId: "call-1",
      delta: "loading",
    });
    assert.deepEqual(toolFrames[2].payload.data, {
      phase: "result",
      name: "browser_navigate",
      toolCallId: "call-1",
      isError: false,
      result: "200 OK",
    });
    assert.deepEqual(toolFrames[3].payload.data, {
      phase: "result",
      name: "exec",
      isError: true,
      result: "exit 1",
    });

    const final = events.find((f) => f.event === "chat" && f.payload.state === "final");
    assert.ok(final, "tool frames never displace the chat frames");
    assert.equal(final.payload.message.content, "Checked the page");
  }));

test("toolEventToAgentStreamData maps runtime tool payload variants", () => {
  const map = _internal.toolEventToAgentStreamData;
  // Alternate field names the runtime may use.
  assert.deepEqual(map("tool.started", { tool: "web_search", call_id: "c9", input: { query: "hermes" } }), {
    phase: "start",
    name: "web_search",
    toolCallId: "c9",
    arguments: { query: "hermes" },
  });
  // A nameless frame still records activity; the client defaults the label.
  assert.deepEqual(map("tool.completed", {}), { phase: "result", isError: false });
  // Failed frames without a result surface the error text as the result body.
  assert.deepEqual(map("tool.failed", { tool_name: "exec", result: { ok: false } }), {
    phase: "result",
    name: "exec",
    isError: true,
    result: { ok: false },
  });
  // Non-tool events and the reasoning pseudo-tool are not forwarded.
  assert.equal(map("assistant.delta", { delta: "x" }), null);
  assert.equal(map("tool.started", { tool_name: "_thinking" }), null);
});

// Presence posts are fire-and-forget, so they can land after the turn that
// fired them resolves; filtering by the agent id each test owns keeps a
// straggler from a previous turn out of the assertions.
const presencePostsFor = (agentId) =>
  bridgeRequests.filter((r) => r.url === "/v1/presence" && r.body && r.body.agent_id === agentId);

test("unified chat.send posts presence to the bridge on run start and end", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("chatP1", "orgChat"));
    tenant.target = runtimeTargetFor();
    const sessionId = `hub_personal_${officeHash("orgChat", "chatP1")}_office-prober`;
    bridgeReply = () => ({ status: 200, payload: { ok: true, changed: true } });
    runtimeHandle = (record, res) => {
      if (record.method === "POST" && record.url === "/api/sessions") {
        jsonReply(res, 200, { ok: true });
        return;
      }
      if (record.method === "POST" && record.url === `/api/sessions/${encodeURIComponent(sessionId)}/chat/stream`) {
        sseHead(res, "run_pp01");
        res.write('event: message.started\ndata: {"message":{"id":"m1","role":"assistant"}}\n\n');
        res.write(`event: assistant.completed\ndata: {"session_id":"${sessionId}","message_id":"m1","content":"Done","partial":false,"interrupted":false}\n\n`);
        res.write("event: done\ndata: {}\n\n");
        res.end();
        return;
      }
      jsonReply(res, 404, { detail: "not found" });
    };
    const sent = await handleMethod(
      tenant,
      "chat.send",
      { sessionKey: "agent:prober:main", message: "Hi" },
      "pp1",
      noopSend,
    );
    const wait = await handleMethod(tenant, "agent.wait", { runId: sent.payload.runId, timeoutMs: 5000 }, "pp2", noopSend);
    assert.equal(wait.payload.status, "done");
    await waitFor(() => presencePostsFor("prober").length >= 2);
    const presence = presencePostsFor("prober");
    assert.equal(presence[0].method, "POST");
    assert.equal(presence[0].auth, "Bearer test-bridge-token");
    assert.deepEqual(presence[0].body, {
      runtime_id: "rt1",
      agent_id: "prober",
      status: "working",
      summary: "In an office chat",
    });
    assert.deepEqual(presence.at(-1).body, {
      runtime_id: "rt1",
      agent_id: "prober",
      status: "idle",
    });
  }));

test("unified chat.send posts error presence when the runtime turn fails", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("chatP2", "orgChat"));
    tenant.target = runtimeTargetFor();
    bridgeReply = () => ({ status: 200, payload: { ok: true } });
    runtimeHandle = (record, res) => jsonReply(res, 500, { detail: "runtime down" });
    const events = [];
    const sent = await handleMethod(
      tenant,
      "chat.send",
      { sessionKey: "agent:failer:main", message: "Hi" },
      "pe1",
      (frame) => events.push(frame),
    );
    await handleMethod(tenant, "agent.wait", { runId: sent.payload.runId, timeoutMs: 5000 }, "pe2", noopSend);
    assert.ok(events.some((f) => f.event === "chat" && f.payload.state === "error"));
    await waitFor(() => presencePostsFor("failer").length >= 2);
    const presence = presencePostsFor("failer");
    assert.equal(presence[0].body.status, "working");
    assert.deepEqual(presence.at(-1).body, {
      runtime_id: "rt1",
      agent_id: "failer",
      status: "error",
      summary: "Office chat turn failed",
    });
  }));

test("a dead presence bridge never fails the chat turn", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("chatP3", "orgChat"));
    tenant.target = runtimeTargetFor();
    const sessionId = `hub_personal_${officeHash("orgChat", "chatP3")}_office-stoic`;
    bridgeReply = () => ({ status: 502, payload: { error: "bridge failure" } });
    runtimeHandle = (record, res) => {
      if (record.method === "POST" && record.url === "/api/sessions") {
        jsonReply(res, 200, { ok: true });
        return;
      }
      if (record.method === "POST" && record.url === `/api/sessions/${encodeURIComponent(sessionId)}/chat/stream`) {
        sseHead(res, "run_pp03");
        res.write('event: message.started\ndata: {"message":{"id":"m1","role":"assistant"}}\n\n');
        res.write(`event: assistant.completed\ndata: {"session_id":"${sessionId}","message_id":"m1","content":"Still fine","partial":false,"interrupted":false}\n\n`);
        res.write("event: done\ndata: {}\n\n");
        res.end();
        return;
      }
      jsonReply(res, 404, { detail: "not found" });
    };
    const events = [];
    const sent = await handleMethod(
      tenant,
      "chat.send",
      { sessionKey: "agent:stoic:main", message: "Hi" },
      "pd1",
      (frame) => events.push(frame),
    );
    const wait = await handleMethod(tenant, "agent.wait", { runId: sent.payload.runId, timeoutMs: 5000 }, "pd2", noopSend);
    assert.equal(wait.payload.status, "done");
    const final = events.find((f) => f.event === "chat" && f.payload.state === "final");
    assert.ok(final, "the turn still finishes when presence posts are rejected");
    assert.equal(final.payload.message.content, "Still fine");
    assert.ok(!events.some((f) => f.event === "chat" && f.payload.state === "error"));
  }));

test("unified chat.abort tears down the HTTP stream and stops the run", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("chatU5", "orgChat"));
    tenant.target = runtimeTargetFor();
    runtimeHandle = (record, res) => {
      if (record.method === "POST" && record.url === "/api/sessions") {
        jsonReply(res, 200, { ok: true });
        return;
      }
      if (record.method === "POST" && record.url.endsWith("/chat/stream")) {
        sseHead(res, "run_77aa88bb");
        res.write('event: assistant.delta\ndata: {"delta":"thinking"}\n\n');
        // Held open: only the client-side abort ends this turn.
        res.on("close", () => {});
        return;
      }
      if (record.method === "POST" && record.url === "/v1/runs/run_77aa88bb/stop") {
        jsonReply(res, 200, { ok: true, status: "cancelled" });
        return;
      }
      jsonReply(res, 404, { detail: "not found" });
    };
    const events = [];
    const sent = await handleMethod(
      tenant,
      "chat.send",
      { sessionKey: "agent:default:main", message: "long job" },
      "uc9",
      (frame) => events.push(frame),
    );
    const runId = sent.payload.runId;
    await waitFor(() => events.some((f) => f.event === "chat" && f.payload.state === "delta"));
    const abortRes = await handleMethod(tenant, "chat.abort", { runId }, "uc10", noopSend);
    assert.equal(abortRes.payload.aborted, 1);
    await waitFor(() => events.some((f) => f.event === "chat" && f.payload.state === "aborted"));
    await waitFor(() =>
      runtimeRequests.some((r) => r.method === "POST" && r.url === "/v1/runs/run_77aa88bb/stop"),
    );
    const wait = await handleMethod(tenant, "agent.wait", { runId, timeoutMs: 5000 }, "uc11", noopSend);
    assert.equal(wait.payload.status, "done");
    assert.ok(!events.some((f) => f.event === "chat" && f.payload.state === "final"));
  }));

test("unified chat.history reads through the sessions API", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("chatU6", "orgChat"));
    tenant.target = runtimeTargetFor();
    const sessionId = `hub_personal_${officeHash("orgChat", "chatU6")}_office-default`;
    runtimeHandle = (record, res) => {
      if (record.method === "GET" && record.url === `/api/sessions/${encodeURIComponent(sessionId)}/messages`) {
        jsonReply(res, 200, {
          data: [
            { id: 1, role: "user", content: "hi" },
            {
              id: 2,
              role: "assistant",
              content: [
                { type: "text", text: "part one" },
                { type: "tool_use", name: "exec" },
                { type: "text", text: "part two" },
              ],
            },
            { id: 3, role: "tool", content: "tool output rows are dropped" },
            { id: 4, role: "assistant", content: "   " },
          ],
        });
        return;
      }
      jsonReply(res, 404, { detail: "not found" });
    };
    const res = await handleMethod(tenant, "chat.history", { sessionKey: "agent:default:main" }, "uh1", noopSend);
    assert.equal(res.ok, true);
    assert.deepEqual(res.payload.messages, [
      { role: "user", content: "hi" },
      { role: "assistant", content: "part one\npart two" },
    ]);

    // A never-created conversation is empty history, not an error.
    const empty = await handleMethod(
      tenant,
      "chat.history",
      { sessionKey: "agent:never-spawned-000000:main" },
      "uh2",
      noopSend,
    );
    assert.equal(empty.ok, true);
    assert.deepEqual(empty.payload.messages, []);
  }));

test("unified chat.history failures are loud error frames", async () =>
  withUnified(async () => {
    const tenant = getTenant(claimsFor("chatU7", "orgChat"));
    tenant.target = runtimeTargetFor();
    runtimeHandle = (record, res) => {
      jsonReply(res, 500, { detail: "session store unavailable" });
    };
    const res = await handleMethod(tenant, "chat.history", { sessionKey: "agent:default:main" }, "uh3", noopSend);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "runtime_error");
    assert.equal(res.error.message, "session store unavailable");
  }));

test("flag off: chat.history stays local and never touches the runtime sessions API", async () => {
  const tenant = getTenant(claimsFor("chatU8", "orgChat"));
  tenant.target = runtimeTargetFor();
  tenant.history.set("agent:default:main", [{ role: "user", content: "local only" }]);
  const before = runtimeRequests.length;
  const res = await handleMethod(tenant, "chat.history", { sessionKey: "agent:default:main" }, "uh4", noopSend);
  assert.equal(res.ok, true);
  assert.deepEqual(res.payload.messages, [{ role: "user", content: "local only" }]);
  assert.equal(runtimeRequests.length, before, "flag off never calls the sessions API");
});
