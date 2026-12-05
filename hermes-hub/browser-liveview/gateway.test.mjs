import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { once } from "node:events";
import { createServer } from "node:http";
import { createLiveViewGateway, sanitizeInput } from "./gateway.mjs";

const { WebSocket, WebSocketServer } = createRequire(import.meta.url)("next/dist/compiled/ws");
const sid = "11111111-1111-4111-8111-111111111111";
const provider = "22222222-2222-4222-8222-222222222222";
const subject = { sid, uid: "33333333-3333-4333-8333-333333333333", org: "44444444-4444-4444-8444-444444444444" };
const secret = "fixture-secret-".repeat(4);

async function fixture(t, revalidateMs = 20, delayUpgradeMs = 0) {
  const upstream = createServer();
  const upstreamWs = new WebSocketServer({ noServer: true });
  upstream.on("upgrade", (request, socket, head) => {
    const upgrade = () => { if (!socket.destroyed) upstreamWs.handleUpgrade(request, socket, head, (ws) => upstreamWs.emit("connection", ws, request)); };
    if (delayUpgradeMs) setTimeout(upgrade, delayUpgradeMs).unref(); else upgrade();
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const state = { active: true, steelActive: true, canControl: true, clock: Date.now(), messages: [], opens: 0 };
  upstreamWs.on("connection", (ws, request) => {
    state.opens++;
    assert.equal(request.url, "/v1/sessions/cast?pageId=PAGE1");
    ws.on("message", (message) => state.messages.push(JSON.parse(message.toString())));
    ws.send(JSON.stringify({ data: "aW1hZ2U=", title: "Fixture", websocketUrl: "must-not-leak" }));
  });
  const server = createLiveViewGateway({ WebSocket, WebSocketServer, now: () => state.clock, revalidateMs,
    config: { secret, hubOrigin: "https://hub.example.test", publicOrigin: "https://view.example.test", steelOrigin: `http://127.0.0.1:${upstream.address().port}` },
    fetchImpl: async (url, options) => {
      if (String(url).startsWith("https://hub.example.test")) {
        assert.equal(options.headers.Authorization, `Bearer ${secret}`);
        const body = JSON.parse(options.body);
        if (!state.active || (body.ticket && body.ticket !== "fixture.valid")) return Response.json({}, { status: 403 });
        if (body.subject) assert.deepEqual(body.subject, subject);
        return Response.json({ subject, providerSessionId: provider, canControl: state.canControl, sessionExpiresAt: new Date(state.clock + 900_000).toISOString(), ticketExpiresAt: state.clock + 60_000 });
      }
      assert.equal(options?.headers?.Authorization, undefined, "Hub secret never goes to Steel");
      if (String(url).endsWith("/live-details")) return Response.json({ pages: [{ id: "PAGE1", title: "Fixture", url: "https://fixture.test" }] });
      return Response.json({ id: provider, status: state.steelActive ? "live" : "released" });
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    for (const socket of upstreamWs.clients) socket.terminate();
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => upstream.close(resolve));
    upstreamWs.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function connect() {
    const response = await fetch(`${base}/connect?ticket=fixture.valid`, { redirect: "manual" });
    assert.equal(response.status, 303);
    const header = response.headers.get("set-cookie");
    assert.match(header, /HttpOnly/);
    assert.match(header, /Secure/);
    assert.match(header, /SameSite=None/);
    assert.match(header, /Partitioned/);
    assert.ok(!header.includes(secret) && !header.includes("fixture.valid"));
    assert.equal(response.headers.get("location"), `/view/${sid}/`);
    return header.split(";", 1)[0];
  }
  function socket(cookie, path = `/view/${sid}/socket?pageId=PAGE1`, origin = "https://view.example.test") {
    return new WebSocket(base.replace("http:", "ws:") + path, { headers: { Cookie: cookie, Origin: origin } });
  }
  return { state, base, connect, socket };
}

test("anonymous discovery and all Steel API routes are closed, including mutations", async (t) => {
  const { base, state } = await fixture(t);
  for (const path of ["/json/version", "/devtools/browser/anything", "/v1/sessions", `/view/${sid}/`]) {
    assert.ok([403, 404].includes((await fetch(base + path)).status));
  }
  assert.equal((await fetch(base + "/v1/sessions", { method: "POST" })).status, 404);
  assert.equal(state.opens, 0);
});

test("one-use exchange scopes opaque cookie to one session and strips ticket from URL", async (t) => {
  const { base, connect } = await fixture(t);
  const cookie = await connect();
  assert.equal((await fetch(`${base}/connect?ticket=fixture.valid`, { redirect: "manual" })).status, 403);
  assert.equal((await fetch(`${base}/view/${provider}/`, { headers: { Cookie: cookie } })).status, 403);
  const response = await fetch(`${base}/view/${sid}/`, { headers: { Cookie: cookie } });
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.ok(!html.includes(secret) && !html.includes("fixture.valid") && !html.includes("devtools"));
});

test("WS forwards only page input; raw CDP is rejected and frame metadata is filtered", async (t) => {
  const { connect, socket, state } = await fixture(t);
  const ws = socket(await connect());
  const framePromise = new Promise((resolve) => ws.on("message", (message) => { if (JSON.parse(message).data) resolve([message]); }));
  await once(ws, "open");
  const [frame] = await framePromise;
  assert.deepEqual(JSON.parse(frame), { data: "aW1hZ2U=", title: "Fixture" });
  ws.send(JSON.stringify({ type: "keyEvent", event: { type: "keyDown", key: "a", text: "a" } }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(state.messages.length, 1);
  ws.send(JSON.stringify({ id: 1, method: "Target.createTarget", params: { url: "https://escape.test" } }));
  const [code] = await once(ws, "close");
  assert.equal(code, 1008);
  assert.equal(state.messages.length, 1);
});

test("WS rejects foreign origins and pages without opening an upstream socket", async (t) => {
  const { connect, socket, state } = await fixture(t);
  const cookie = await connect();
  for (const [path, origin] of [[`/view/${sid}/socket?pageId=FOREIGN`, "https://view.example.test"], [`/view/${sid}/socket?pageId=PAGE1`, "https://attacker.test"]]) {
    const ws = socket(cookie, path, origin);
    await once(ws, "error");
  }
  assert.equal(state.opens, 0);
});

test("existing WebSockets close on owner revocation, Steel replacement or cookie expiry", async (t) => {
  for (const change of ["owner", "steel", "expiry"]) {
    await t.test(change, async (child) => {
      const { connect, socket, state } = await fixture(child);
      const ws = socket(await connect());
      await once(ws, "open");
      if (change === "owner") state.active = false;
      if (change === "steel") state.steelActive = false;
      if (change === "expiry") state.clock += 601_000;
      const [code] = await once(ws, "close");
      assert.equal(code, 1008);
    });
  }
});

test("input sanitizer rejects arbitrary browser operations and malformed coordinates", () => {
  for (const value of [{ type: "navigation" }, { type: "closeTab" }, { type: "mouseEvent", event: { type: "mousePressed", x: -1, y: 2 } }, { type: "keyEvent", event: { type: "evaluate" } }]) assert.equal(sanitizeInput(value), null);
});

test("gateway refuses to start without its server-only signing secret", () => {
  assert.throws(() => createLiveViewGateway({ WebSocket, WebSocketServer, config: { hubOrigin: "https://hub.test", publicOrigin: "https://view.test", steelOrigin: "http://steel:3000" } }), /SECRET/);
});

test("read-only preview refuses input until takeover and revokes it when the agent resumes", async (t) => {
  const { connect, socket, state } = await fixture(t);
  state.canControl = false;
  const ws = socket(await connect());
  await once(ws, "open");
  const input = JSON.stringify({ type: "keyEvent", event: { type: "keyDown", text: "a" } });
  ws.send(input);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(state.messages.length, 0);
  const waitControl = (expected) => new Promise((resolve) => ws.on("message", (message) => { const state = JSON.parse(message); if (state.type === "viewState" && state.canControl === expected) resolve(); }));
  const granted = waitControl(true);
  state.canControl = true;
  await granted;
  ws.send(input);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(state.messages.length, 1);
  const revoked = waitControl(false);
  state.canControl = false;
  await revoked;
  ws.send(input);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(state.messages.length, 1);
  ws.close();
});

test("input rechecks takeover before forwarding even between periodic checks", async (t) => {
  const { connect, socket, state } = await fixture(t, 2000);
  const ws = socket(await connect());
  await once(ws, "open");
  await new Promise((resolve) => setTimeout(resolve, 20));
  state.canControl = false;
  ws.send(JSON.stringify({ type: "keyEvent", event: { type: "keyDown", text: "a" } }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(state.messages.length, 0);
  ws.close();
});

test("input rejects a replaced Steel session even while the old Hub row remains active", async (t) => {
  const { connect, socket, state } = await fixture(t, 2000);
  const ws = socket(await connect());
  await once(ws, "open");
  await new Promise((resolve) => setTimeout(resolve, 20));
  state.steelActive = false;
  ws.send(JSON.stringify({ type: "keyEvent", event: { type: "keyDown", text: "a" } }));
  const [code] = await once(ws, "close");
  assert.equal(code, 1008);
  assert.equal(state.messages.length, 0);
});

test("closing while the upstream handshake is pending is idempotent", async (t) => {
  const { connect, socket } = await fixture(t, 2000, 100);
  const ws = socket(await connect());
  await once(ws, "open");
  ws.send(JSON.stringify({ method: "Browser.close" }));
  const [code] = await once(ws, "close");
  assert.equal(code, 1008);
});
