import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PAGE_ID = /^[a-zA-Z0-9_-]{1,100}$/;
const COOKIE = "__Secure-hermes_browser_view";
const COOKIE_TTL = 600_000;
const html = readFileSync(new URL("./viewer.html", import.meta.url));
const script = readFileSync(new URL("./viewer.js", import.meta.url));

const finite = (value, min, max) => typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
const text = (value, limit) => typeof value === "string" && value.length <= limit ? value : undefined;

/** Reconstruct an allowlisted input message. Never tunnel raw CDP. */
export function sanitizeInput(value) {
  if (!value || typeof value !== "object" || value.method || !value.event || typeof value.event !== "object") return null;
  const event = value.event;
  const modifiers = Number.isInteger(event.modifiers) && finite(event.modifiers, 0, 15) ? event.modifiers : 0;
  if (value.type === "paste" && typeof event.text === "string" && event.text.length > 0 && event.text.length <= 2000) {
    return { type: "paste", event: { text: event.text } };
  }
  if (value.type === "mouseEvent") {
    if (!["mousePressed", "mouseReleased", "mouseMoved", "mouseWheel"].includes(event.type) || !finite(event.x, 0, 8192) || !finite(event.y, 0, 8192)) return null;
    return { type: "mouseEvent", event: { type: event.type, x: event.x, y: event.y, modifiers,
      button: ["left", "right", "middle", "none"].includes(event.button) ? event.button : "none",
      clickCount: Number.isInteger(event.clickCount) && finite(event.clickCount, 0, 3) ? event.clickCount : 1,
      deltaX: finite(event.deltaX, -10000, 10000) ? event.deltaX : 0,
      deltaY: finite(event.deltaY, -10000, 10000) ? event.deltaY : 0 } };
  }
  if (value.type === "keyEvent" && ["keyDown", "keyUp", "char", "rawKeyDown"].includes(event.type)) {
    return { type: "keyEvent", event: { type: event.type, key: text(event.key, 100), code: text(event.code, 100),
      text: text(event.text, 2000), keyCode: Number.isInteger(event.keyCode) && finite(event.keyCode, 0, 65535) ? event.keyCode : 0, modifiers } };
  }
  return null;
}

// Steel's casting bridge only accepts one character in a CDP "char" event.
export function steelInputMessages(input) {
  return input.type === "paste"
    ? Array.from(input.event.text, (character) => ({ type: "keyEvent", event: { type: "char", text: character } }))
    : [input];
}

/** The injected WebSocket classes let tests use local sockets with no Steel or Hub. */
export function createLiveViewGateway({ config, WebSocket, WebSocketServer, fetchImpl = fetch, now = Date.now, revalidateMs = 2000 }) {
  if (typeof config.secret !== "string" || config.secret.length < 32) throw new Error("BROWSER_LIVEVIEW_SECRET requires at least 32 characters");
  const hub = new URL(config.hubOrigin);
  const publicOrigin = new URL(config.publicOrigin).origin;
  const steel = new URL(config.steelOrigin);
  if (hub.protocol !== "https:" || new URL(publicOrigin).protocol !== "https:" || !["http:", "https:"].includes(steel.protocol)) throw new Error("Invalid live view origins");
  const records = new Map();
  const usedTickets = new Map();
  const wss = new WebSocketServer({ noServer: true, maxPayload: 8192 });

  async function json(url, options = {}) {
    const response = await fetchImpl(url, { ...options, signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error("authorization unavailable");
    return response.json();
  }
  async function authorize(body) {
    const result = await json(new URL("/api/browser/live-view/authorize", hub), {
      method: "POST", headers: { Authorization: `Bearer ${config.secret}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    if (![result.subject?.sid, result.subject?.uid, result.subject?.org, result.providerSessionId].every((id) => typeof id === "string" && UUID.test(id)) || !(Date.parse(result.sessionExpiresAt) > now())) throw new Error("invalid authorization");
    return result;
  }
  async function permission(record) {
    if (record.expiresAt <= now()) throw new Error("view expired");
    const authorization = await authorize({ subject: record.subject });
    if (JSON.stringify(authorization.subject) !== JSON.stringify(record.subject) || authorization.providerSessionId !== record.providerSessionId) throw new Error("session replaced");
    record.canControl = authorization.canControl === true;
    return record.canControl;
  }
  async function check(record) {
    await permission(record);
    // This pinned Steel backend owns one active session. Wrong ids return a
    // synthetic released row; never use the global cast until exact id matches.
    const session = await json(new URL(`/v1/sessions/${record.providerSessionId}`, steel));
    if (session.id !== record.providerSessionId || session.status !== "live") throw new Error("Steel session replaced");
  }
  async function pages(record) {
    const result = await json(new URL(`/v1/sessions/${record.providerSessionId}/live-details`, steel));
    if (!Array.isArray(result.pages)) throw new Error("pages unavailable");
    await check(record); // Reject a replacement that raced with page discovery.
    return result.pages.filter((page) => typeof page.id === "string" && PAGE_ID.test(page.id)).slice(0, 40).map((page) => ({ id: page.id, title: text(page.title, 200) || "Browser tab" }));
  }
  function cookieRecord(request, sessionId) {
    const token = (request.headers.cookie ?? "").split(";").map((part) => part.trim()).find((part) => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
    const record = records.get(token);
    if (!record || record.subject.sid !== sessionId || record.expiresAt <= now()) throw new Error("view unavailable");
    return record;
  }
  function respond(response, status, body, contentType = "text/plain; charset=utf-8") {
    response.writeHead(status, { "Content-Type": contentType });
    response.end(body);
  }
  const server = createServer(async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Content-Security-Policy", `default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; frame-ancestors ${hub.origin}; base-uri 'none'; form-action 'none'`);
    try {
      const url = new URL(request.url, publicOrigin);
      for (const [token, record] of records) if (record.expiresAt <= now()) records.delete(token);
      for (const [hash, expiry] of usedTickets) if (expiry <= now()) usedTickets.delete(hash);
      if (request.method !== "GET") return respond(response, 404, "Not found");
      if (url.pathname === "/viewer.js") return respond(response, 200, script, "text/javascript; charset=utf-8");
      if (url.pathname === "/connect") {
        const ticket = url.searchParams.get("ticket") ?? "";
        if (!/^[\w-]+\.[\w-]+$/.test(ticket) || ticket.length > 2000 || usedTickets.size >= 5000 || records.size >= 1000) throw new Error("invalid ticket");
        const hash = createHash("sha256").update(ticket).digest("hex");
        if (usedTickets.has(hash)) throw new Error("ticket already consumed");
        usedTickets.set(hash, now() + 60_000); // Reserve before awaiting authorization.
        const authorized = await authorize({ ticket });
        if (!Number.isFinite(authorized.ticketExpiresAt) || authorized.ticketExpiresAt <= now() || authorized.ticketExpiresAt > now() + 60_000) throw new Error("expired ticket");
        const record = { subject: authorized.subject, providerSessionId: authorized.providerSessionId, expiresAt: Math.min(now() + COOKIE_TTL, Date.parse(authorized.sessionExpiresAt)) };
        await check(record);
        const token = randomBytes(32).toString("base64url");
        records.set(token, record);
        const path = `/view/${record.subject.sid}/`;
        response.setHeader("Set-Cookie", `${COOKIE}=${token}; Path=${path}; Max-Age=${Math.floor((record.expiresAt - now()) / 1000)}; HttpOnly; Secure; SameSite=None; Partitioned`);
        response.setHeader("Location", path);
        return respond(response, 303, "");
      }
      const match = url.pathname.match(/^\/view\/([0-9a-f-]{36})\/(pages)?$/i);
      if (!match || !UUID.test(match[1])) return respond(response, 404, "Not found");
      const record = cookieRecord(request, match[1]);
      await check(record);
      return match[2] ? respond(response, 200, JSON.stringify({ pages: await pages(record), canControl: record.canControl }), "application/json") : respond(response, 200, html, "text/html; charset=utf-8");
    } catch { return respond(response, 403, "This browser view expired or is unavailable. Reopen it from Hermes Hub."); }
  });
  server.on("upgrade", async (request, socket, head) => {
    try {
      const url = new URL(request.url, publicOrigin);
      const match = url.pathname.match(/^\/view\/([0-9a-f-]{36})\/socket$/i);
      const pageId = url.searchParams.get("pageId") ?? "";
      if (request.method !== "GET" || request.headers.origin !== publicOrigin || !match || !PAGE_ID.test(pageId)) throw new Error("invalid socket");
      const record = cookieRecord(request, match[1]);
      await check(record);
      if (!(await pages(record)).some((page) => page.id === pageId)) throw new Error("foreign page");
      wss.handleUpgrade(request, socket, head, (client) => {
        const endpoint = new URL("/v1/sessions/cast", steel);
        endpoint.protocol = steel.protocol === "https:" ? "wss:" : "ws:";
        endpoint.searchParams.set("pageId", pageId);
        const upstream = new WebSocket(endpoint, { maxPayload: 8 * 1024 * 1024, handshakeTimeout: 5000 });
        let checking = false;
        let closing = false;
        let inputAuthorization = null;
        let pendingInput = 0;
        let lastCanControl = record.canControl;
        const publishControl = () => {
          lastCanControl = record.canControl;
          if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify({ type: "viewState", canControl: lastCanControl }));
        };
        publishControl();
        const disconnectUpstream = () => {
          if (upstream.readyState === WebSocket.CONNECTING) upstream.terminate();
          else if (upstream.readyState === WebSocket.OPEN) upstream.close();
        };
        const close = () => {
          if (closing) return;
          closing = true;
          if (client.readyState === WebSocket.OPEN) client.close(1008, "View expired or unavailable");
          disconnectUpstream();
        };
        const interval = setInterval(async () => {
          if (checking) return;
          checking = true;
          try {
            await check(record);
            if (record.canControl !== lastCanControl) publishControl();
          } catch { record.canControl = false; close(); }
          finally { checking = false; }
        }, revalidateMs);
        interval.unref();
        client.on("message", async (message, binary) => {
          pendingInput++;
          try {
            if (binary || pendingInput > 256 || record.expiresAt <= now()) throw new Error("expired input");
            const input = sanitizeInput(JSON.parse(message.toString()));
            if (!input) throw new Error("disallowed input");
            // Recheck the desired takeover state before forwarding. Input that
            // arrives together shares one in-flight check and keeps its order.
            inputAuthorization ??= check(record).then(() => record.canControl).finally(() => { inputAuthorization = null; });
            const granted = await inputAuthorization;
            if (record.canControl !== lastCanControl) publishControl();
            if (!granted || !record.canControl || record.expiresAt <= now()) return;
            if (upstream.readyState === WebSocket.OPEN && client.readyState === WebSocket.OPEN) {
              for (const message of steelInputMessages(input)) upstream.send(JSON.stringify(message));
            }
          } catch { close(); }
          finally { pendingInput--; }
        });
        upstream.on("message", (message, binary) => {
          try {
            if (binary || record.expiresAt <= now()) throw new Error("invalid frame");
            const frame = JSON.parse(message.toString());
            if (frame.type === "targetClosed") return close();
            if (typeof frame.data === "string" && frame.data.length <= 7 * 1024 * 1024 && /^[a-zA-Z0-9+/=]+$/.test(frame.data) && client.readyState === WebSocket.OPEN) {
              client.send(JSON.stringify({ data: frame.data, title: text(frame.title, 200) || "Browser tab" }));
            }
          } catch { close(); }
        });
        upstream.on("error", close);
        upstream.on("close", close);
        client.on("error", close);
        client.on("close", () => { closing = true; clearInterval(interval); disconnectUpstream(); });
      });
    } catch { socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); }
  });
  server.on("close", () => { for (const client of wss.clients) client.terminate(); wss.close(); });
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { WebSocket, WebSocketServer } = await import("ws");
  createLiveViewGateway({ WebSocket, WebSocketServer, config: {
    secret: process.env.BROWSER_LIVEVIEW_SECRET,
    hubOrigin: process.env.BROWSER_HUB_ORIGIN,
    publicOrigin: process.env.BROWSER_PUBLIC_VIEW_BASE_URL,
    steelOrigin: process.env.STEEL_BASE_URL || "http://steel:3000",
  } }).listen(8081, "0.0.0.0");
}
