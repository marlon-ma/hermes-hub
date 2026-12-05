"use strict";

/**
 * Hub Office Adapter — multi-tenant Hermes gateway for the embedded 3D office.
 *
 * Derived from server/hermes-gateway-adapter.js (upstream Claw3D), rebuilt for
 * the hub deployment:
 *
 *   - `connect` REQUIRES a hub-minted token (lib/hermes/office-token.ts mints
 *     it; same HMAC scheme verified here with OFFICE_GATEWAY_SECRET). No
 *     token, no session — the upstream adapter accepted anyone on the port.
 *   - The token carries only a runtime id. The upstream base URL and API key
 *     are resolved server-side from HERMES_RUNTIME_TARGETS_FILE (same file
 *     the hub uses), so runtime credentials never reach the browser.
 *   - ALL office state (history, roster, sessions, cron, event fan-out) is
 *     namespaced per (org, user). Broadcasts only reach the same tenant's
 *     connections. State persists per tenant under OFFICE_STATE_DIR.
 *   - Upstream fixes: aborted SSE streams no longer leak a pending promise
 *     (close handler resolves), history replayed into the model is capped,
 *     and client-supplied workspace paths are ignored.
 *
 * Environment variables:
 *   OFFICE_GATEWAY_SECRET        Shared HMAC secret with the hub (required, >= 32 chars)
 *   HERMES_RUNTIME_TARGETS_FILE  runtimeId → {base_url, api_key, profile} JSON (required)
 *   OFFICE_ADAPTER_PORT          WebSocket port (default 18790, loopback only)
 *   OFFICE_STATE_DIR             Per-tenant state root (default ~/.hermes-hub/office3d)
 *   OFFICE_AGENT_NAME            Orchestrator display name (default "Saad")
 *   HERMES_MODEL                 Default model id (default "hermes")
 *   OFFICE_UNIFIED               "1" proxies tasks.*, cron.*, usage.cost,
 *                                notifications.*, and activity.list to the
 *                                runtime worker bridge, advertises the
 *                                "tasks", "notifications", and "activity"
 *                                capabilities, and rides chat on the runtime
 *                                sessions API (one transcript with Ask Stack;
 *                                tenant state.json stops storing chat).
 *                                Any other value keeps today's behavior
 *                                (tasks.list -> [], mutations ->
 *                                method_not_supported, chat -> completions
 *                                loop, cron.* -> in-memory store,
 *                                usage.cost -> {}; cron.run is unsupported
 *                                either way — the fake local run is gone).
 *   HERMES_BRIDGE_URL            Runtime-worker kanban bridge base URL
 *                                (default http://127.0.0.1:8788, loopback only)
 *   HERMES_HUB_BRIDGE_TOKEN      Shared bearer token for the kanban bridge
 *                                (same token the worker's /v1/board checks)
 */

const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

function loadDotenvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    const [, key, rawValue] = match;
    if (process.env[key] !== undefined) continue;
    let value = rawValue.trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
  ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

loadDotenvFile(path.join(process.cwd(), ".env.local"));
loadDotenvFile(path.join(process.cwd(), ".env"));

const HOME = process.env.HOME || "/tmp";
const ADAPTER_PORT = parseInt(process.env.OFFICE_ADAPTER_PORT || "18790", 10);
const OFFICE_GATEWAY_SECRET = process.env.OFFICE_GATEWAY_SECRET || "";
const TARGETS_FILE = process.env.HERMES_RUNTIME_TARGETS_FILE || "";
const STATE_DIR =
  process.env.OFFICE_STATE_DIR || path.join(HOME, ".hermes-hub", "office3d");
// The main desk's display name: the workspace's own assistant. Company
// offices talk to Stack, personal offices to Saad; OFFICE_AGENT_NAME pins one
// name for every tenant (legacy single-tenant deployments).
function officeAgentName(mode) {
  if (process.env.OFFICE_AGENT_NAME) return process.env.OFFICE_AGENT_NAME;
  return mode === "company" ? "Stack" : "Saad";
}
const DEFAULT_MODEL = process.env.HERMES_MODEL || "hermes";

// The main desk's id. It is the runtime's real default profile name ("default"
// — what the kanban CLI calls the profile that lives at /opt/data), NOT a
// Claw3D-era orchestrator label: this id becomes the kanban assignee of every
// card created at the main desk, the office conversation id (office-<id>),
// and the presence key. 2026-09-07: it was "hermes", so cards created from the
// main desk sat in "ready" forever — no profile by that name ever dispatches.
const AGENT_ID = "default";
const MAIN_KEY = "main";
const MAIN_SESSION_KEY = `agent:${AGENT_ID}:${MAIN_KEY}`;
const MAX_TOOL_ROUNDS = 8;
// Cap what gets replayed into the model per turn. Full transcripts still
// persist and render; this only bounds prompt growth.
const MAX_CONTEXT_MESSAGES = 60;

// ---------------------------------------------------------------------------
// Hub token verification — mirror of lib/hermes/office-token.ts
// ---------------------------------------------------------------------------

function verifyOfficeToken(token, secret, nowMs = Date.now()) {
  if (typeof token !== "string" || !secret) return null;
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const payloadB64 = token.slice(0, dot);
  const given = token.slice(dot + 1);
  const expected = crypto
    .createHmac("sha256", secret)
    .update(payloadB64)
    .digest("base64url");
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!payload || payload.v !== 1 || typeof payload.exp !== "number") return null;
  if (payload.exp * 1000 <= nowMs) return null;
  if (
    typeof payload.uid !== "string" ||
    typeof payload.org !== "string" ||
    typeof payload.rt !== "string"
  ) {
    return null;
  }
  // Mode is part of the tenant identity (getTenant keys on it and state files
  // are namespaced by it), so an unknown value is rejected rather than
  // coerced. Absent means company: tokens minted before the claim existed
  // keep verifying, and they land in the company namespace they always had.
  if (payload.mode === undefined) {
    payload.mode = "company";
  } else if (payload.mode !== "company" && payload.mode !== "personal") {
    return null;
  }
  return payload;
}

// ---------------------------------------------------------------------------
// Runtime target resolution — same file format lib/hermes/runtime-target.ts
// reads: { [runtimeId]: { base_url, api_key, profile? } }
// ---------------------------------------------------------------------------

let targetsCache = { at: 0, data: null };

function loadRuntimeTarget(runtimeId) {
  if (!TARGETS_FILE) throw new Error("HERMES_RUNTIME_TARGETS_FILE is not configured");
  const now = Date.now();
  if (!targetsCache.data || now - targetsCache.at > 5000) {
    const raw = fs.readFileSync(TARGETS_FILE, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("runtime targets file is invalid");
    }
    targetsCache = { at: now, data: parsed };
  }
  const entry = targetsCache.data[runtimeId];
  if (!entry || typeof entry !== "object") {
    throw new Error(`runtime ${runtimeId} is not in the targets file`);
  }
  const baseUrl = typeof entry.base_url === "string" ? entry.base_url.replace(/\/$/, "") : "";
  const apiKey = typeof entry.api_key === "string" ? entry.api_key : "";
  const profile = typeof entry.profile === "string" ? entry.profile.trim() : "";
  if (!baseUrl) throw new Error(`runtime ${runtimeId} has no base_url`);
  // Match lib/hermes/runtime-client.ts runtimePath(): prefix /p/<profile> when set.
  const url = profile ? `${baseUrl}/p/${encodeURIComponent(profile)}` : baseUrl;
  return { baseUrl: url, apiKey };
}

// ---------------------------------------------------------------------------
// Per-tenant state
// ---------------------------------------------------------------------------

/** @type {Map<string, object>} tenantKey → tenant */
const tenants = new Map();

function safeSegment(value) {
  return String(value).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80);
}

// safeSegment is not injective (sanitizing + truncation can map two distinct
// ids to the same string). For the ON-DISK state path, append a short hash of
// the raw value so two tenants can never share a state.json. Display-only uses
// of safeSegment (workspace labels) don't need this.
function pathSegment(value) {
  const raw = String(value);
  const hash = crypto.createHash("sha256").update(raw).digest("hex").slice(0, 10);
  return `${safeSegment(raw)}-${hash}`;
}

function randomId() {
  return crypto.randomBytes(8).toString("hex");
}

function orchestratorPrompt(name) {
  return `You are ${name}, an AI orchestrator managing a team of sub-agents in a virtual 3D office.

You have tools to build and manage your team autonomously:

- **spawn_agent**: Create a new specialist agent with a name, role, instructions, and settings (wipe/continuity/boundaries).
- **delegate_task**: Send a task to a specific agent and receive their response.
- **list_team**: See all current team members and their IDs, names, and roles.
- **configure_agent**: Update an agent's name, role/title, instructions, or settings.
- **dismiss_agent**: Remove an agent from the team.
- **read_agent_context**: Read the recent conversation history of another agent to understand what they are currently working on. Use this for coordination — before delegating a task, check if the agent already has relevant context.

When given a goal:
1. Analyse what specialist roles are needed.
2. spawn_agent for each specialist.
3. delegate_task to assign work and coordinate.
4. Use read_agent_context to check what an agent has done or is doing before re-delegating.
5. Synthesise results into a final answer for the user.

Each spawned agent appears as an animated character in the 3D office — walking when active, standing when idle.
Be concise in your responses to the user; do the heavy lifting via tool calls.`;
}

function tenantStateFile(tenant) {
  // Company keeps the pre-mode path (deployed tenants must not lose their
  // state); personal gets its own subdirectory so the two workspaces of one
  // person can never share a state.json.
  const dir = path.join(STATE_DIR, pathSegment(tenant.org), pathSegment(tenant.uid));
  return tenant.mode === "personal"
    ? path.join(dir, "personal", "state.json")
    : path.join(dir, "state.json");
}

function loadTenantState(tenant) {
  try {
    const raw = fs.readFileSync(tenantStateFile(tenant), "utf8");
    const data = JSON.parse(raw);
    if (data && typeof data === "object") {
      if (data.sessions && typeof data.sessions === "object") {
        for (const [key, messages] of Object.entries(data.sessions)) {
          if (Array.isArray(messages)) tenant.history.set(key, messages);
        }
      }
      if (Array.isArray(data.registry)) {
        for (const agent of data.registry) {
          if (agent && typeof agent.id === "string" && agent.id !== AGENT_ID) {
            tenant.registry.set(agent.id, agent);
          }
        }
      }
      if (data.settings && typeof data.settings === "object") {
        for (const [key, value] of Object.entries(data.settings)) {
          if (value && typeof value === "object") tenant.sessionSettings.set(key, value);
        }
      }
    }
  } catch {
    // First visit or unreadable state — start fresh.
  }
}

function saveTenantState(tenant) {
  if (tenant.persistTimer) clearTimeout(tenant.persistTimer);
  tenant.persistTimer = setTimeout(() => {
    tenant.persistTimer = null;
    try {
      const sessions = {};
      for (const [key, messages] of tenant.history.entries()) {
        if (messages.length > 0) sessions[key] = messages;
      }
      const data = {
        sessions,
        registry: [...tenant.registry.values()].filter((a) => a.id !== AGENT_ID),
        settings: Object.fromEntries(tenant.sessionSettings.entries()),
      };
      const file = tenantStateFile(tenant);
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data), { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (err) {
      console.warn("[office-adapter] Could not save tenant state:", err?.message || err);
    }
  }, 500);
}

function getTenant(claims) {
  // Mode is part of the key: one person's company and personal offices are
  // different trust domains, so they must be distinct tenants — separate
  // registries, histories, state files, and event fan-out sets.
  const mode = normalizeWorkspaceMode(claims.mode);
  const key = `${claims.org}:${claims.uid}:${mode}`;
  let tenant = tenants.get(key);
  if (!tenant) {
    tenant = {
      key,
      org: claims.org,
      uid: claims.uid,
      runtimeId: claims.rt,
      mode,
      target: null,
      history: new Map(),
      sessionSettings: new Map(),
      agentFiles: new Map(),
      activeRuns: new Map(),
      cronJobs: new Map(),
      registry: new Map(),
      sendEventFns: new Set(),
      persistTimer: null,
      modelsCache: { list: null, at: 0 },
    };
    tenant.registry.set(AGENT_ID, {
      id: AGENT_ID,
      name: officeAgentName(mode),
      workspace: `office/${safeSegment(claims.uid)}/workspace-main`,
      role: "Orchestrator",
      systemPrompt: orchestratorPrompt(officeAgentName(mode)),
      settings: { wipe: false, continuity: true, model: DEFAULT_MODEL },
    });
    loadTenantState(tenant);
    tenants.set(key, tenant);
  }
  // The routing id may move (the hub re-homing a workspace to another
  // runtime); mode cannot — it is baked into the key above.
  tenant.runtimeId = claims.rt;
  return tenant;
}

// verifyOfficeToken already validates the claim ("company" | "personal",
// defaulting company for pre-mode tokens); this normalizes the same way for
// callers that hand getTenant raw claims (tests, future entry points).
function normalizeWorkspaceMode(mode) {
  return mode === "personal" ? "personal" : "company";
}

function getHistory(tenant, sessionKey) {
  if (!tenant.history.has(sessionKey)) tenant.history.set(sessionKey, []);
  return tenant.history.get(sessionKey);
}

function clearHistory(tenant, sessionKey) {
  tenant.history.delete(sessionKey);
  saveTenantState(tenant);
}

function broadcastEvent(tenant, frame) {
  for (const fn of tenant.sendEventFns) {
    try {
      fn(frame);
    } catch {
      /* ignore */
    }
  }
}

function redactSecrets(tenant, value) {
  if (typeof value !== "string" || !value) return value;
  let redacted = value;
  const apiKey = tenant?.target?.apiKey;
  if (apiKey) redacted = redacted.split(apiKey).join("[REDACTED]");
  redacted = redacted.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]");
  return redacted;
}

function sanitizeErrorMessage(tenant, error) {
  if (!error) return "Unknown error";
  if (typeof error === "string") return redactSecrets(tenant, error);
  return redactSecrets(tenant, error.message || String(error));
}

// ---------------------------------------------------------------------------
// Runtime kanban bridge (OFFICE_UNIFIED=1) — proxies tasks.* to the
// runtime-worker's loopback bridge (GET /v1/board, POST /v1/task).
// Env is read per call, not at require time, so tests can toggle the flag and
// the token/URL without re-importing the module.
// ---------------------------------------------------------------------------

const KANBAN_BRIDGE_DEFAULT_URL = "http://127.0.0.1:8788";

function officeUnifiedEnabled() {
  return process.env.OFFICE_UNIFIED === "1";
}

function bridgeFetch(apiPath, { method = "GET", body, timeoutMs = 3000 } = {}) {
  return new Promise((resolve, reject) => {
    const baseUrl = (process.env.HERMES_BRIDGE_URL || KANBAN_BRIDGE_DEFAULT_URL).replace(/\/$/, "");
    const token = process.env.HERMES_HUB_BRIDGE_TOKEN || "";
    if (!token) {
      reject(new Error("task bridge is not configured (HERMES_HUB_BRIDGE_TOKEN unset)"));
      return;
    }
    let url;
    try {
      url = new URL(baseUrl + apiPath);
    } catch {
      reject(new Error(`Invalid bridge URL: ${baseUrl}${apiPath}`));
      return;
    }
    const transport = url.protocol === "https:" ? https : http;
    const headers = { Authorization: `Bearer ${token}` };
    let bodyStr = null;
    if (body !== undefined) {
      bodyStr = JSON.stringify(body);
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(bodyStr);
    }
    const req = transport.request(
      {
        hostname: url.hostname,
        port: url.port ? parseInt(url.port, 10) : url.protocol === "https:" ? 443 : 80,
        path: url.pathname + (url.search || ""),
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("error", reject);
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let payload;
          try {
            payload = raw.trim() ? JSON.parse(raw) : {};
          } catch {
            payload = null;
          }
          if (res.statusCode >= 400 || payload === null || typeof payload !== "object") {
            const message =
              payload && typeof payload.error === "string" && payload.error
                ? payload.error
                : `task bridge HTTP ${res.statusCode}`;
            reject(new Error(message));
            return;
          }
          resolve(payload);
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("task bridge timeout")));
    req.on("error", reject);
    if (bodyStr !== null) req.write(bodyStr);
    req.end();
  });
}

// Status mapping table — bridge (hermes kanban CLI vocabulary, see
// KANBAN_STATUSES in runtime-worker/hermes_runtime_worker.py) to the office
// board lanes (claw3d/src/features/office/tasks/types.ts TASK_BOARD_STATUSES:
// todo / in_progress / blocked / review / done).
//
//   bridge      →  office
//   ---------------------------
//   triage      →  todo
//   todo        →  todo
//   scheduled   →  todo
//   ready       →  todo
//   running     →  in_progress
//   blocked     →  blocked
//   done        →  done
//   archived    →  done  (archived: true on the card)
//
// No bridge status maps to "review" — the runtime kanban has no review lane.
const BRIDGE_STATUS_TO_OFFICE_STATUS = {
  triage: "todo",
  todo: "todo",
  scheduled: "todo",
  ready: "todo",
  running: "in_progress",
  blocked: "blocked",
  done: "done",
  archived: "done",
};

// Office status → POST /v1/task move target. "in_progress" is deliberately
// absent: the board has no CLI verb to force a card into running — dispatch
// is the dispatcher's job. "review" has no runtime lane at all.
const OFFICE_STATUS_TO_MOVE_TARGET = {
  todo: "ready",
  blocked: "blocked",
  done: "done",
};

function bridgeTaskToOfficeCard(task) {
  if (!task || typeof task !== "object" || typeof task.id !== "string" || !task.id) return null;
  const str = (value) => (typeof value === "string" && value ? value : null);
  const createdAt = str(task.createdAt) || new Date().toISOString();
  const updatedAt = str(task.completedAt) || str(task.startedAt) || createdAt;
  return {
    id: task.id,
    title: str(task.title) || "",
    description: str(task.latestSummary) || str(task.result) || "",
    status: BRIDGE_STATUS_TO_OFFICE_STATUS[task.status] || "todo",
    assignedAgentId: str(task.assignee),
    createdAt,
    updatedAt,
    lastActivityAt: str(task.completedAt) || str(task.startedAt) || null,
    runId: null,
    notes: [],
    archived: task.status === "archived",
  };
}

// Runtime skill inventory → office skill status entries (OFFICE_UNIFIED=1).
// GET /v1/skills serves the installed-skill mirror the hub's Skills page
// reads ({key, name, description, enabled, source}); each row becomes the
// SkillStatusEntry shape claw3d's skill-status consumers parse
// (claw3d/src/lib/skills/types.ts). The runtime inventory carries no
// filesystem paths, requirement probes, or install options, so those fields
// are honest empties: eligible with nothing missing, and never removable or
// installable through gateway RPCs (the sources are not openclaw-managed
// paths this adapter could touch).
function bridgeSkillToStatusEntry(row) {
  if (!row || typeof row !== "object") return null;
  const name = typeof row.name === "string" ? row.name.trim() : "";
  if (!name) return null;
  const key = typeof row.key === "string" && row.key.trim() ? row.key.trim() : name;
  const source = typeof row.source === "string" && row.source.trim() ? row.source.trim() : "local";
  const emptyRequirements = () => ({ bins: [], anyBins: [], env: [], config: [], os: [] });
  return {
    name,
    description: typeof row.description === "string" ? row.description : "",
    // Mirror vocabulary (builtin/hub/local), not an openclaw source: keeps
    // the marketplace's remove affordances off for runtime-managed skills.
    source,
    bundled: source === "builtin",
    filePath: "",
    baseDir: "",
    skillKey: key,
    always: false,
    disabled: row.enabled === false,
    blockedByAllowlist: false,
    eligible: true,
    requirements: emptyRequirements(),
    missing: emptyRequirements(),
    configChecks: [],
    install: [],
  };
}

// Runtime routines → office playbook cards (OFFICE_UNIFIED=1). GET
// /v1/routines serves the container's real cron scheduler (the same store
// mirrored into runtime_agent_routines); each row becomes the CronJobSummary
// shape the office cron panels render (claw3d/src/lib/cron/types.ts). The
// runtime scheduler carries no agent binding or payload, so those fields are
// display-level: jobs hang off the orchestrator and the payload echoes the
// routine name. The bridge's `ops` descriptor says which mutations are real —
// today patch {enabled} only; add/remove/run answer 501 and surface as loud
// error frames rather than fakes.

const INTERVAL_DISPLAY_RE = /^(\d+)(ms|s|m|h|d)$/;
const INTERVAL_UNIT_MS = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 };

function intervalDisplayToMs(display) {
  const match = INTERVAL_DISPLAY_RE.exec(display);
  if (!match) return null; // bare numbers are ambiguous (s? ms?) — don't guess
  const value = parseInt(match[1], 10) * INTERVAL_UNIT_MS[match[2]];
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function bridgeRoutineToCronJob(routine) {
  if (!routine || typeof routine !== "object" || typeof routine.id !== "string" || !routine.id) {
    return null;
  }
  const name = typeof routine.name === "string" && routine.name ? routine.name : routine.id;
  const display = typeof routine.scheduleDisplay === "string" ? routine.scheduleDisplay : "";
  const everyMs = routine.scheduleKind === "interval" ? intervalDisplayToMs(display) : null;
  const schedule = everyMs !== null ? { kind: "every", everyMs } : { kind: "cron", expr: display };
  const iso = (value) => {
    const ms = typeof value === "string" ? Date.parse(value) : NaN;
    return Number.isFinite(ms) ? ms : null;
  };
  const nextRunAtMs = iso(routine.nextRunAt);
  const lastRunAtMs = iso(routine.lastRunAt);
  const state = {};
  if (nextRunAtMs !== null) state.nextRunAtMs = nextRunAtMs;
  if (lastRunAtMs !== null) state.lastRunAtMs = lastRunAtMs;
  if (routine.lastRunOk === true) state.lastStatus = "ok";
  else if (routine.lastRunOk === false) state.lastStatus = "error";
  return {
    id: routine.id,
    name,
    agentId: AGENT_ID,
    sessionKey: MAIN_SESSION_KEY,
    description:
      typeof routine.deliveryTarget === "string" && routine.deliveryTarget
        ? `Delivers to ${routine.deliveryTarget}`
        : "",
    enabled: routine.enabled !== false,
    deleteAfterRun: false,
    updatedAtMs: lastRunAtMs !== null ? lastRunAtMs : 0,
    schedule,
    sessionTarget: "main",
    wakeMode: "next-heartbeat",
    payload: { kind: "systemEvent", text: name },
    state,
  };
}

// Runtime usage → office cost analytics (OFFICE_UNIFIED=1). GET /v1/usage
// serves per-day aggregates of the hub's model_usage_rollups rows (the same
// table the hub dashboard's spend meter reads), one entry per day. Each
// entry becomes the CostDailyRow shape useUsageAnalytics parses
// (claw3d/src/features/office/hooks/useUsageAnalytics.ts normalizeCostDaily).
// The rollup carries no cache columns and no per-bucket cost split, so those
// fields are honest zeros; totalCost is the day's est_cost_usd, 0 when the
// price map had no entry for the models used (unpriced, not free — the chart
// needs a number, and the hub renders the same days as approximations).

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

// The bridge window is anchored on today; ask for enough days to cover the
// requested start date (default 30, capped at the bridge's 90-day maximum).
function usageWindowDays(startDate) {
  if (!DATE_ONLY_RE.test(startDate)) return 30;
  const startMs = Date.parse(`${startDate}T00:00:00Z`);
  if (!Number.isFinite(startMs)) return 30;
  const days = Math.floor((Date.now() - startMs) / 86400000) + 1;
  return Math.min(90, Math.max(1, days));
}

function bridgeUsageDayToCostRow(entry) {
  if (!entry || typeof entry !== "object" || typeof entry.day !== "string" || !entry.day) {
    return null;
  }
  const count = (value) => (Number.isFinite(value) ? value : 0);
  const input = count(entry.promptTokens);
  const output = count(entry.completionTokens);
  return {
    date: entry.day,
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    inputCost: 0,
    outputCost: 0,
    cacheReadCost: 0,
    cacheWriteCost: 0,
    totalCost: count(entry.estCostUsd),
  };
}

// Hub notifications → office inbox rows (OFFICE_UNIFIED=1). GET
// /v1/notifications serves the same personal_notifications rows — and the
// same unread count — the hub bell reads (app/api/notifications/route.ts),
// already scoped to one (org, user) and capped at 30 by the bridge RPC. Rows
// arrive in the bridge's camelCase shape and pass through; anything without
// an id is dropped rather than guessed at.
function bridgeNotificationToOfficeRow(row) {
  if (!row || typeof row !== "object" || typeof row.id !== "string" || !row.id) return null;
  const str = (value) => (typeof value === "string" && value ? value : null);
  return {
    id: row.id,
    eventKind: str(row.eventKind) || "notification",
    title: str(row.title) || "",
    body: str(row.body) || "",
    hubLink: str(row.hubLink),
    status: str(row.status) || "pending",
    errorCode: str(row.errorCode),
    readAt: str(row.readAt),
    createdAt: str(row.createdAt) || new Date().toISOString(),
  };
}

// Durable run history → office audit log rows (OFFICE_UNIFIED=1). GET
// /v1/activity serves recent task executions from the runtime's kanban store
// (title, assignee, timestamps, latest run outcome), already sorted newest
// first and capped by the bridge. Rows arrive in the bridge's camelCase shape
// and pass through; anything without an id/taskId/title is dropped rather
// than guessed at.
function bridgeActivityToOfficeRow(row) {
  if (!row || typeof row !== "object") return null;
  const str = (value) => (typeof value === "string" && value ? value : null);
  const id = str(row.id);
  const taskId = str(row.taskId);
  const title = str(row.title);
  if (!id || !taskId || !title) return null;
  return {
    id,
    taskId,
    runRef: Number.isInteger(row.runRef) ? row.runRef : null,
    title,
    assignee: str(row.assignee),
    status: str(row.status) || "unknown",
    outcome: row.outcome === "ok" || row.outcome === "error" ? row.outcome : null,
    error: str(row.error),
    startedAt: str(row.startedAt),
    finishedAt: str(row.finishedAt),
    sessionId: str(row.sessionId),
  };
}

// Office roster seeding (OFFICE_UNIFIED=1) — GET /v1/assignees entries become
// office agents. The bridge assignee name IS the office agent id (the worker
// stamps `id` only on profile-shaped names, and tasks.* already sends office
// agent ids to the bridge as assignee names verbatim), so task assignment and
// chat session keys round-trip with no translation table.
const DEFAULT_BRIDGE_AGENT_ID = "default";
// The profile files Hermes reads, at the worker's /v1/agent-files (SOUL.md,
// AGENTS.md at the profile root; USER.md and MEMORY.md under memories/).
const HUB_AGENT_FILES = new Set(["SOUL.md", "AGENTS.md", "USER.md", "MEMORY.md"]);

// Office cron schedules → the `hermes cron` schedule grammar: {kind:"every",
// everyMs} becomes "every 30m" / "every 2h" / "every 1d" (largest exact unit);
// {kind:"cron", expr} passes through. Null when nothing usable was given.
function officeScheduleToCron(schedule) {
  if (!schedule || typeof schedule !== "object") return null;
  if (schedule.kind === "cron" && typeof schedule.expr === "string" && schedule.expr.trim()) {
    return schedule.expr.trim();
  }
  if (schedule.kind === "every" && Number.isFinite(schedule.everyMs) && schedule.everyMs > 0) {
    const minutes = Math.max(1, Math.round(schedule.everyMs / 60000));
    if (minutes % 1440 === 0) return `every ${minutes / 1440}d`;
    if (minutes % 60 === 0) return `every ${minutes / 60}h`;
    return `every ${minutes}m`;
  }
  return null;
}
// The CLI roster lists "none" — the unassigned sentinel, not an agent.
const UNASSIGNED_SENTINEL = "none";
// Mirror of the worker's profile-name shape (hermes_runtime_worker.py
// assignees()): what it admits as an office-seedable id, we admit as one.
const BRIDGE_AGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function bridgeAssigneeToOfficeAgent(tenant, entry) {
  if (!entry || typeof entry !== "object") return null;
  const agentId = typeof entry.id === "string" ? entry.id : "";
  if (!BRIDGE_AGENT_ID_RE.test(agentId) || agentId === UNASSIGNED_SENTINEL) return null;
  const name = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : agentId;
  return {
    id: agentId,
    name,
    workspace: `office/${safeSegment(tenant.uid)}/workspace-${agentId}`,
    identity: { name, emoji: "🤖" },
    role: typeof entry.role === "string" ? entry.role : "",
  };
}

// Office presence → hub Agents tab (OFFICE_UNIFIED=1). Chat run transitions
// post to the bridge best-effort: presence is decoration on the hub side, so
// a slow or absent bridge must never block or fail the chat path — hence the
// short timeout and the swallowed rejection.
const PRESENCE_TIMEOUT_MS = 2000;

function postBridgePresence(tenant, agentId, status, summary) {
  if (!officeUnifiedEnabled()) return;
  if (typeof agentId !== "string" || !BRIDGE_AGENT_ID_RE.test(agentId)) return;
  try {
    const body = { runtime_id: tenant.runtimeId, agent_id: agentId, status };
    if (summary) body.summary = summary;
    bridgeFetch("/v1/presence", { method: "POST", body, timeoutMs: PRESENCE_TIMEOUT_MS }).catch(
      () => {
        /* fire-and-forget: lost presence is invisible, a broken chat is not */
      },
    );
  } catch {
    /* an unconfigured bridge is not the chat path's problem either */
  }
}

// Realtime nudges (OFFICE_UNIFIED=1): after a successful board or inbox
// mutation, every connected socket of the SAME tenant gets a changed frame —
// {event:"tasks"|"notifications", payload:{kind:"changed"}} — so open offices
// refresh immediately instead of waiting out their safety-net poll. The frame
// carries no row data on purpose: receivers re-list through the normal read
// path, so there is no second copy of the board to keep consistent.
function broadcastChanged(tenant, event) {
  broadcastEvent(tenant, { type: "event", event, payload: { kind: "changed" } });
}

// The bridge may answer 200 with "task": null when the mutation itself
// succeeded but the post-mutation read-back failed. The office client still
// expects a record echo, so synthesize one from what we asked for.
function fallbackOfficeCard(taskId, status) {
  const now = new Date().toISOString();
  return {
    id: taskId,
    title: "",
    description: "",
    status: status || "todo",
    assignedAgentId: null,
    createdAt: now,
    updatedAt: now,
    lastActivityAt: null,
    runId: null,
    notes: [],
    archived: false,
  };
}

// ---------------------------------------------------------------------------
// Hermes HTTP API helpers (per-tenant target)
// ---------------------------------------------------------------------------

function hermesRequest(target, method, apiPath, body, opts = {}) {
  return new Promise((resolve, reject) => {
    const urlStr = target.baseUrl + apiPath;
    let url;
    try {
      url = new URL(urlStr);
    } catch {
      reject(new Error(`Invalid URL: ${urlStr}`));
      return;
    }
    const transport = url.protocol === "https:" ? https : http;
    const headers = { ...(opts.headers || {}) };
    let bodyStr = null;
    if (body !== undefined) {
      bodyStr = JSON.stringify(body);
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(bodyStr);
    }
    if (target.apiKey) headers["Authorization"] = `Bearer ${target.apiKey}`;
    const req = transport.request(
      {
        hostname: url.hostname,
        port: url.port ? parseInt(url.port, 10) : url.protocol === "https:" ? 443 : 80,
        path: url.pathname + (url.search || ""),
        method,
        headers,
        // Socket idle timeout: fires whenever the connection goes quiet for
        // the window, covering both a stalled connect and a stream that stops
        // delivering frames (SSE keepalive lines re-arm it).
        ...(opts.timeoutMs ? { timeout: opts.timeoutMs } : {}),
      },
      resolve,
    );
    if (opts.timeoutMs) {
      req.on("timeout", () => {
        req.destroy(new Error(`runtime request idle for ${Math.round(opts.timeoutMs / 1000)}s`));
      });
    }
    req.on("error", reject);
    if (bodyStr !== null) req.write(bodyStr);
    req.end();
  });
}

const hermesPost = (target, apiPath, body) => hermesRequest(target, "POST", apiPath, body);
const hermesGet = (target, apiPath) => hermesRequest(target, "GET", apiPath);

async function readJsonBody(res) {
  const chunks = [];
  for await (const chunk of res) chunks.push(Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

function extractOpenAiStyleError(payload, fallbackMessage) {
  if (payload && typeof payload === "object") {
    const message =
      typeof payload?.error?.message === "string" ? payload.error.message.trim() : "";
    if (message) return message;
  }
  return fallbackMessage;
}

async function fetchHermesModels(tenant) {
  const now = Date.now();
  if (tenant.modelsCache.list && now - tenant.modelsCache.at < 30_000) {
    return tenant.modelsCache.list;
  }
  const res = await hermesGet(tenant.target, "/v1/models");
  if (res.statusCode >= 400) {
    res.resume();
    throw new Error(`Hermes models API HTTP ${res.statusCode}`);
  }
  const payload = await readJsonBody(res);
  const models = Array.isArray(payload?.data)
    ? payload.data
        .map((entry) => (typeof entry?.id === "string" ? entry.id.trim() : ""))
        .filter(Boolean)
    : [];
  tenant.modelsCache = { list: models, at: now };
  return models;
}

async function resolveHermesModel(tenant, requestedModel) {
  const trimmed = typeof requestedModel === "string" ? requestedModel.trim() : "";
  const normalized = trimmed.includes("/") ? trimmed.split("/").pop().trim() : trimmed;
  try {
    const models = await fetchHermesModels(tenant);
    if (models.length === 0) return normalized || trimmed || DEFAULT_MODEL;
    const candidates = [trimmed, normalized, DEFAULT_MODEL]
      .map((value) => (typeof value === "string" ? value.trim() : ""))
      .filter(Boolean);
    for (const candidate of candidates) {
      const exact = models.find((modelId) => modelId === candidate);
      if (exact) return exact;
    }
    for (const candidate of candidates) {
      const suffix = models.find((modelId) => modelId.endsWith(`/${candidate}`));
      if (suffix) return suffix;
    }
    return models[0];
  } catch {
    return normalized || trimmed || DEFAULT_MODEL;
  }
}

async function completeOneTurn(tenant, messages, model, tools) {
  const resolvedModel = await resolveHermesModel(tenant, model);
  const body = { model: resolvedModel, messages, stream: false };
  if (tools && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = "auto";
  }
  const res = await hermesPost(tenant.target, "/v1/chat/completions", body);
  const payload = await readJsonBody(res);
  if (res.statusCode >= 400) {
    throw new Error(extractOpenAiStyleError(payload, `Hermes API HTTP ${res.statusCode}`));
  }
  const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null;
  const message = choice?.message || {};
  const textContent =
    typeof message?.content === "string"
      ? message.content
      : Array.isArray(message?.content)
        ? message.content
            .map((part) => (typeof part?.text === "string" ? part.text : ""))
            .join("")
        : "";
  const finishReason =
    typeof choice?.finish_reason === "string" && choice.finish_reason
      ? choice.finish_reason
      : "stop";
  const toolCalls = Array.isArray(message?.tool_calls)
    ? message.tool_calls.map((tc) => {
        let args = {};
        const rawArgs = tc?.function?.arguments;
        if (typeof rawArgs === "string" && rawArgs.trim()) {
          try {
            args = JSON.parse(rawArgs);
          } catch {
            args = { _raw: rawArgs };
          }
        }
        return {
          id: typeof tc?.id === "string" ? tc.id : randomId(),
          name: typeof tc?.function?.name === "string" ? tc.function.name : "",
          args,
        };
      })
    : [];
  return { textContent, toolCalls, finishReason, resolvedModel };
}

async function streamOneTurn(tenant, messages, model, tools, onTextDelta, abortCheck) {
  const body = { model, messages, stream: true };
  if (tools && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = "auto";
  }

  const resolvedModel = await resolveHermesModel(tenant, model);
  body.model = resolvedModel;
  const res = await hermesPost(tenant.target, "/v1/chat/completions", body);
  if (res.statusCode >= 400) {
    res.resume();
    throw new Error(`Hermes API HTTP ${res.statusCode}`);
  }

  let textContent = "";
  let finishReason = "stop";
  const toolCallAccum = {};
  let buffer = "";

  await new Promise((resolve, reject) => {
    res.on("data", (chunk) => {
      if (abortCheck && abortCheck()) {
        res.destroy();
        return;
      }
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed === "data: [DONE]") continue;
        if (!trimmed.startsWith("data: ")) continue;
        try {
          const data = JSON.parse(trimmed.slice(6));
          const choice = data?.choices?.[0];
          if (!choice) continue;
          if (typeof choice.finish_reason === "string" && choice.finish_reason) {
            finishReason = choice.finish_reason;
          }
          const delta = choice.delta || {};
          if (typeof delta.content === "string" && delta.content) {
            textContent += delta.content;
            if (onTextDelta) onTextDelta(textContent);
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const idx = typeof tc.index === "number" ? tc.index : 0;
              if (!toolCallAccum[idx]) toolCallAccum[idx] = { id: "", name: "", argsStr: "" };
              if (tc.id) toolCallAccum[idx].id = tc.id;
              if (tc.function?.name) toolCallAccum[idx].name += tc.function.name;
              if (tc.function?.arguments) toolCallAccum[idx].argsStr += tc.function.arguments;
            }
          }
        } catch {
          /* ignore malformed */
        }
      }
    });
    res.on("end", resolve);
    // Upstream bug fix: res.destroy() on abort emits only "close" — without
    // this handler the promise never settles and the run leaks forever.
    res.on("close", resolve);
    res.on("error", reject);
  });

  const toolCalls = Object.values(toolCallAccum).map((tc) => {
    let args = {};
    try {
      args = JSON.parse(tc.argsStr);
    } catch {
      args = { _raw: tc.argsStr };
    }
    return { id: tc.id, name: tc.name, args };
  });

  const wasAborted = Boolean(abortCheck && abortCheck());
  if (!wasAborted && !textContent.trim() && toolCalls.length === 0 && finishReason === "stop") {
    const fallback = await completeOneTurn(tenant, messages, resolvedModel, tools);
    return {
      textContent: fallback.textContent,
      toolCalls: fallback.toolCalls,
      finishReason: fallback.finishReason,
    };
  }

  return { textContent, toolCalls, finishReason };
}

// ---------------------------------------------------------------------------
// Runtime sessions chat (OFFICE_UNIFIED=1) — office conversations ride the
// same runtime session store Ask Stack lists (GET /api/sessions?source=dashboard),
// so a chat in the office is a hub conversation with zero mirroring.
// ---------------------------------------------------------------------------

// Must stay in lockstep with lib/hermes/runtime-client.ts identityPrefix()
// (CURRENT_IDENTITY_HASH_LENGTH = 12 — NOT the 16-char legacy length). A
// shared test vector is committed on both sides so drift fails CI.
const IDENTITY_HASH_LENGTH = 12;

function identityHash(org, uid) {
  return crypto
    .createHash("sha256")
    .update(`${org}:${uid}`)
    .digest("hex")
    .slice(0, IDENTITY_HASH_LENGTH);
}

// hub_<mode>_<hash12>_office-<agentId> — the "office-" conversation segment
// keeps the id inside the hub's admitted alphabet (/^[a-zA-Z0-9_-]{1,80}$/,
// agent ids here are "hermes" or slug-hex6) and cannot collide with the
// "agent-<uuid>-" / "agent-setup-" / "hub-smoke-" prefixes the hub badges or
// filters on (runtime-client.ts listRuntimeConversations).
function officeSessionId(tenant, agentId) {
  return `hub_${tenant.mode}_${identityHash(tenant.org, tenant.uid)}_office-${agentId}`;
}

// Port of runtime-client.ts runtimeSessionTitle(): the runtime has a unique
// index on titles, so a deterministic session-id suffix keeps two
// conversations that open with the same sentence from colliding. The hub
// strips the suffix before display.
function runtimeSessionTitle(title, sessionId) {
  const suffix = ` · ${sessionId.slice(-12)}`;
  const readable = (typeof title === "string" ? title.replace(/\s+/g, " ").trim() : "") || "Conversation";
  return `${readable.slice(0, Math.max(1, 72 - suffix.length)).trimEnd()}${suffix}`;
}

// Sessions-API errors come in FastAPI ({detail}) or OpenAI ({error:{message}})
// shape depending on the failing layer.
function extractRuntimeApiError(payload, fallbackMessage) {
  if (payload && typeof payload === "object") {
    const nested =
      payload.error && typeof payload.error === "object" && typeof payload.error.message === "string"
        ? payload.error.message
        : typeof payload.error === "string"
          ? payload.error
          : "";
    const detail = typeof payload.detail === "string" ? payload.detail : "";
    const message = (nested || detail).trim();
    if (message) return message;
  }
  return fallbackMessage;
}

// Mirrors the worker's runtime_stream_idle(): seconds a chat stream may go
// fully silent before it is abandoned. Env override shares the worker's name.
const RUNTIME_STREAM_IDLE_DEFAULT_MS = 300_000;

function runtimeStreamIdleMs() {
  const raw = (process.env.HERMES_RUNTIME_STREAM_IDLE_SECONDS || "").trim();
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed * 1000 : RUNTIME_STREAM_IDLE_DEFAULT_MS;
}

// Create-if-absent, mirroring streamRuntimeChat (runtime-client.ts): POST every
// turn; 409 is ambiguous ("id exists" — fine — vs "another session owns this
// title"), so on 409 verify the session itself answers before streaming into it.
async function ensureRuntimeSession(tenant, sessionId, title) {
  const createRes = await hermesPost(tenant.target, "/api/sessions", {
    id: sessionId,
    // MANDATORY: the hub lists with ?source=dashboard — without this stamp the
    // conversation never appears in Ask Stack.
    source: "dashboard",
    title: runtimeSessionTitle(title, sessionId),
  });
  if (createRes.statusCode === 409) {
    createRes.resume();
    const check = await hermesGet(
      tenant.target,
      `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
    );
    check.resume();
    if (check.statusCode >= 400) {
      throw new Error(`runtime session ${sessionId} exists under another owner (HTTP ${check.statusCode})`);
    }
    return;
  }
  let payload = null;
  try {
    payload = await readJsonBody(createRes);
  } catch {
    payload = null;
  }
  if (createRes.statusCode >= 400) {
    throw new Error(
      extractRuntimeApiError(payload, `runtime sessions API HTTP ${createRes.statusCode}`),
    );
  }
}

// One SSE frame: "event: <name>\ndata: <json>\n\n". Keepalive/comment lines
// (":" prefixed) carry neither field and fall through as {eventName:"message",
// data:null}.
function parseSseFrame(frame) {
  let eventName = "message";
  const dataLines = [];
  for (const line of frame.split("\n")) {
    if (line.startsWith("event:")) eventName = line.slice(6).trim();
    else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
  }
  if (dataLines.length === 0) return { eventName, data: null };
  let data = null;
  try {
    data = JSON.parse(dataLines.join("\n"));
  } catch {
    data = null;
  }
  return { eventName, data };
}

// Runtime tool.* SSE events → the agent-stream tool frames the claw3d event
// bridge already parses ({event:"agent", payload:{runId, sessionKey,
// stream:"tool", data:{phase,...}}} — classifyGatewayEventKind routes them,
// planRuntimeAgentEvent renders phase "start"/"progress" as a tool-call line
// and phase "result" through extractToolLines). This is what turns the desk
// monitors' "Reconstructed from activity" screens into real telemetry.
const RUNTIME_TOOL_EVENT_PHASES = {
  "tool.started": "start",
  "tool.progress": "progress",
  "tool.completed": "result",
  "tool.failed": "result",
};

// The runtime rides its reasoning stream on tool.progress under this reserved
// name (mirrored in components/hermes-composer.tsx): it is thinking text, not
// tool activity, so it must not render as a tool line in the office.
const RUNTIME_THINKING_TOOL_NAME = "_thinking";

function toolEventToAgentStreamData(eventName, payload) {
  const phase = RUNTIME_TOOL_EVENT_PHASES[eventName];
  if (!phase) return null;
  const record = payload && typeof payload === "object" ? payload : {};
  const str = (value) => (typeof value === "string" && value.trim() ? value.trim() : "");
  const name = str(record.tool_name) || str(record.tool);
  if (name === RUNTIME_THINKING_TOOL_NAME) return null;
  const data = { phase };
  if (name) data.name = name;
  const toolCallId = str(record.tool_call_id) || str(record.toolCallId) || str(record.call_id);
  if (toolCallId) data.toolCallId = toolCallId;
  if (phase !== "result") {
    const args =
      record.arguments !== undefined
        ? record.arguments
        : record.args !== undefined
          ? record.args
          : record.input;
    if (args !== undefined && args !== null) data.arguments = args;
    if (phase === "progress" && typeof record.delta === "string" && record.delta) {
      data.delta = record.delta;
    }
    return data;
  }
  data.isError = eventName === "tool.failed";
  const result =
    record.result !== undefined
      ? record.result
      : record.output !== undefined
        ? record.output
        : record.content;
  if (result !== undefined && result !== null) {
    data.result = result;
  } else if (data.isError && str(record.error)) {
    data.result = str(record.error);
  }
  return data;
}

/**
 * POST /api/sessions/{id}/chat/stream and reduce the session-chat-v1 SSE
 * events to what the office client needs. assistant.delta frames carry
 * INCREMENTAL chunks while the claw3d chat frames carry CUMULATIVE content,
 * so `onDelta` receives the accumulated text. tool.* frames are mapped through
 * toolEventToAgentStreamData and handed to `onToolEvent` as agent-stream data.
 *
 * `onCancel` receives a function that aborts the turn: it destroys the socket
 * (the runtime latches disconnect as Stop) and best-effort POSTs
 * /v1/runs/{runId}/stop, mirroring stopRuntimeChatRun.
 */
async function streamRuntimeSessionTurn(tenant, { sessionId, message, instructions, onDelta, onToolEvent, abortCheck, onCancel }) {
  const body = { message };
  if (instructions) body.instructions = instructions;
  const res = await hermesRequest(
    tenant.target,
    "POST",
    `/api/sessions/${encodeURIComponent(sessionId)}/chat/stream`,
    body,
    {
      headers: {
        Accept: "text/event-stream",
        // Same gateway session identity the hub's non-agent chat route sends,
        // so office turns and Ask Stack turns share one session key.
        "X-Hermes-Session-Key": `${tenant.uid}:${tenant.mode}`,
      },
      timeoutMs: runtimeStreamIdleMs(),
    },
  );
  if (res.statusCode >= 400) {
    let payload = null;
    try {
      payload = await readJsonBody(res);
    } catch {
      payload = null;
    }
    throw new Error(extractRuntimeApiError(payload, `runtime sessions API HTTP ${res.statusCode}`));
  }

  const runIdHeader = res.headers["x-hermes-run-id"];
  const runId = typeof runIdHeader === "string" ? runIdHeader : "";
  let accumulated = "";
  let finalText = null;
  let cancelled = false;
  let failure = null;
  let buffer = "";

  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    res.destroy();
    if (runId) {
      hermesPost(tenant.target, `/v1/runs/${encodeURIComponent(runId)}/stop`)
        .then((stopRes) => stopRes.resume())
        .catch(() => {
          /* the destroyed socket already latched Stop */
        });
    }
  };

  const handleFrame = (frame) => {
    const { eventName, data } = parseSseFrame(frame);
    if (eventName === "assistant.delta") {
      const delta = data && typeof data.delta === "string" ? data.delta : "";
      if (delta) {
        accumulated += delta;
        if (onDelta && !cancelled) onDelta(accumulated);
      }
    } else if (eventName === "assistant.completed") {
      finalText = data && typeof data.content === "string" ? data.content : accumulated;
    } else if (eventName === "run.cancelled") {
      cancelled = true;
    } else if (eventName === "error" || eventName === "run.failed") {
      const message2 =
        (data && typeof data.message === "string" && data.message) ||
        (data && typeof data.error === "string" && data.error) ||
        "runtime stream error";
      failure = new Error(message2);
    } else if (RUNTIME_TOOL_EVENT_PHASES[eventName]) {
      // Real screen telemetry: forward tool activity so the office desk
      // monitors can show what the agent is actually doing (the reasoning
      // pseudo-tool is filtered inside the mapper).
      if (onToolEvent && !cancelled) {
        const toolData = toolEventToAgentStreamData(eventName, data);
        if (toolData) onToolEvent(toolData);
      }
    }
  };

  await new Promise((resolve, reject) => {
    if (onCancel) onCancel(cancel);
    if (abortCheck && abortCheck()) cancel();
    res.on("data", (chunk) => {
      if (abortCheck && abortCheck() && !cancelled) {
        cancel();
        return;
      }
      buffer += chunk.toString("utf8").replace(/\r\n/g, "\n");
      const frames = buffer.split("\n\n");
      buffer = frames.pop() ?? "";
      for (const frame of frames) handleFrame(frame);
    });
    res.on("end", () => {
      if (buffer.trim()) handleFrame(buffer);
      resolve();
    });
    // A destroyed socket (abort, idle timeout) emits only "close"/"error" —
    // both must settle the promise or the run leaks forever.
    res.on("close", resolve);
    res.on("error", (err) => {
      if (cancelled) resolve();
      else reject(err);
    });
  });

  if (failure && !cancelled) throw failure;
  return { finalText: finalText !== null ? finalText : accumulated, cancelled, runId };
}

// Read-through history: GET /api/sessions/{id}/messages, keep only textual
// user/assistant rows (tool rounds and empty turns are session detail, not
// transcript), flatten content-part arrays — the same filtering
// getRuntimeConversationMessages applies hub-side.
async function fetchRuntimeSessionHistory(tenant, sessionId) {
  const res = await hermesGet(
    tenant.target,
    `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
  );
  if (res.statusCode === 404) {
    // Never-created conversation: empty history, not an error.
    res.resume();
    return [];
  }
  let payload = null;
  try {
    payload = await readJsonBody(res);
  } catch {
    payload = null;
  }
  if (res.statusCode >= 400 || !payload || typeof payload !== "object") {
    throw new Error(extractRuntimeApiError(payload, `runtime sessions API HTTP ${res.statusCode}`));
  }
  const rows = Array.isArray(payload.data) ? payload.data : [];
  return rows.flatMap((row) => {
    if (!row || (row.role !== "user" && row.role !== "assistant")) return [];
    const content = messagePartsText(row.content);
    if (!content.trim()) return [];
    return [{ role: row.role, content }];
  });
}

function messagePartsText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part) =>
      part && typeof part === "object" && part.type === "text" && typeof part.text === "string"
        ? [part.text]
        : [],
    )
    .join("\n");
}

// ---------------------------------------------------------------------------
// Team management tools (OpenAI function-calling format)
// ---------------------------------------------------------------------------

const TEAM_TOOLS = [
  {
    type: "function",
    function: {
      name: "spawn_agent",
      description: "Create a new sub-agent team member. Returns the agent's ID.",
      parameters: {
        type: "object",
        required: ["name", "role"],
        properties: {
          name: { type: "string", description: "Display name, e.g. 'Backend Dev'" },
          role: { type: "string", description: "Short role description, e.g. 'Python backend specialist'" },
          instructions: { type: "string", description: "System prompt / instructions for this agent" },
          wipe: { type: "boolean", description: "Clear history before each run (stateless). Default false." },
          continuity: { type: "boolean", description: "Maintain full conversation history. Default true." },
          boundaries: { type: "string", description: "Hard constraints on what this agent may do" },
          model: { type: "string", description: "Model to use. Defaults to the runtime default." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delegate_task",
      description: "Send a task or question to a specific team member and get their response.",
      parameters: {
        type: "object",
        required: ["agent_id", "message"],
        properties: {
          agent_id: { type: "string", description: "ID returned by spawn_agent" },
          message: { type: "string", description: "The task, question, or instructions to send" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_team",
      description: "List all current team members with their IDs, names, and roles.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "configure_agent",
      description: "Update an existing agent's name, role/title, instructions, or settings.",
      parameters: {
        type: "object",
        required: ["agent_id"],
        properties: {
          agent_id: { type: "string" },
          name: { type: "string" },
          role: { type: "string", description: "Short role or title shown below the agent name in the office." },
          instructions: { type: "string" },
          wipe: { type: "boolean" },
          continuity: { type: "boolean" },
          boundaries: { type: "string" },
          model: { type: "string" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "dismiss_agent",
      description: "Remove an agent from the team.",
      parameters: {
        type: "object",
        required: ["agent_id"],
        properties: {
          agent_id: { type: "string" },
          reason: { type: "string" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_agent_context",
      description:
        "Read the recent conversation history of another agent to understand what they are working on. Useful for coordination and avoiding duplicate work.",
      parameters: {
        type: "object",
        required: ["agent_id"],
        properties: {
          agent_id: { type: "string", description: "ID of the agent whose context you want to read" },
          last_n: { type: "number", description: "How many recent messages to return (default 10, max 40)" },
        },
      },
    },
  },
];

// ---------------------------------------------------------------------------
// Tool executors (per tenant)
// ---------------------------------------------------------------------------

function presenceSnapshot(tenant) {
  return {
    type: "event",
    event: "presence",
    payload: {
      sessions: {
        recent: [],
        byAgent: [...tenant.registry.keys()].map((aid) => ({ agentId: aid, recent: [] })),
      },
    },
  };
}

async function execSpawnAgent(tenant, args) {
  const name = (typeof args.name === "string" ? args.name : "Agent").trim() || "Agent";
  const role = (typeof args.role === "string" ? args.role : "").trim();
  const instructions = typeof args.instructions === "string" ? args.instructions.trim() : "";
  const boundaries = typeof args.boundaries === "string" ? args.boundaries.trim() : "";
  const model =
    typeof args.model === "string" && args.model.trim() ? args.model.trim() : DEFAULT_MODEL;
  const wipe = Boolean(args.wipe);
  const continuity = args.continuity !== false;
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const newId = `${slug}-${randomId().slice(0, 6)}`;

  let systemPrompt = instructions || `You are ${name}, a ${role || "specialist"} agent.`;
  if (boundaries) systemPrompt += `\n\nBoundaries: ${boundaries}`;

  tenant.registry.set(newId, {
    id: newId,
    name,
    workspace: `office/${safeSegment(tenant.uid)}/workspace-${slug}`,
    role,
    systemPrompt,
    settings: { wipe, continuity, model, boundaries },
  });
  saveTenantState(tenant);
  broadcastEvent(tenant, presenceSnapshot(tenant));
  return JSON.stringify({ ok: true, agent_id: newId, name, role });
}

async function execDelegateTask(tenant, args) {
  const targetId = typeof args.agent_id === "string" ? args.agent_id.trim() : "";
  const message = typeof args.message === "string" ? args.message.trim() : "";
  if (!targetId || !message) {
    return JSON.stringify({ ok: false, error: "agent_id and message required" });
  }

  const agent = tenant.registry.get(targetId);
  if (!agent) return JSON.stringify({ ok: false, error: `Agent ${targetId} not found` });

  const sessionKey = `agent:${targetId}:${MAIN_KEY}`;
  const history = getHistory(tenant, sessionKey);
  const model = agent.settings.model || DEFAULT_MODEL;

  const systemMsg = agent.systemPrompt ? [{ role: "system", content: agent.systemPrompt }] : [];
  const contextHistory = agent.settings.wipe ? [] : history.slice(-MAX_CONTEXT_MESSAGES);
  const messages = [...systemMsg, ...contextHistory, { role: "user", content: message }];

  const subRunId = randomId();
  let seqCounter = 0;
  const emitSub = (state, extra) => {
    broadcastEvent(tenant, {
      type: "event",
      event: "chat",
      seq: seqCounter++,
      payload: { runId: subRunId, sessionKey, state, ...extra },
    });
  };

  emitSub("delta", { message: { role: "assistant", content: "…" } });

  let responseText = "";
  try {
    const result = await streamOneTurn(
      tenant,
      messages,
      model,
      [],
      (partial) => {
        responseText = partial;
        emitSub("delta", { message: { role: "assistant", content: partial } });
      },
      null,
    );
    responseText = result.textContent;

    if (agent.settings.continuity !== false) {
      history.push({ role: "user", content: message });
      history.push({ role: "assistant", content: responseText });
      saveTenantState(tenant);
    }

    emitSub("final", {
      stopReason: "end_turn",
      message: { role: "assistant", content: responseText },
    });
    broadcastEvent(tenant, {
      type: "event",
      event: "presence",
      payload: {
        sessions: {
          recent: [{ key: sessionKey, updatedAt: Date.now() }],
          byAgent: [{ agentId: targetId, recent: [{ key: sessionKey, updatedAt: Date.now() }] }],
        },
      },
    });
  } catch (err) {
    const message2 = sanitizeErrorMessage(tenant, err);
    emitSub("error", { errorMessage: message2 });
    return JSON.stringify({ ok: false, error: message2 });
  }

  return JSON.stringify({ ok: true, agent_id: targetId, response: responseText });
}

function execListTeam(tenant) {
  const members = [...tenant.registry.values()].map((a) => ({
    id: a.id,
    name: a.name,
    role: a.role || "",
    settings: a.settings,
  }));
  return JSON.stringify({ team: members });
}

function execConfigureAgent(tenant, args) {
  const targetId = typeof args.agent_id === "string" ? args.agent_id.trim() : "";
  const agent = tenant.registry.get(targetId);
  if (!agent) return JSON.stringify({ ok: false, error: `Agent ${targetId} not found` });
  if (typeof args.name === "string" && args.name.trim()) agent.name = args.name.trim();
  if (typeof args.role === "string") agent.role = args.role.trim();
  if (typeof args.instructions === "string") agent.systemPrompt = args.instructions;
  if (typeof args.wipe === "boolean") agent.settings.wipe = args.wipe;
  if (typeof args.continuity === "boolean") agent.settings.continuity = args.continuity;
  if (typeof args.boundaries === "string") {
    agent.settings.boundaries = args.boundaries;
    if (agent.systemPrompt && args.boundaries) {
      agent.systemPrompt =
        agent.systemPrompt.replace(/\n\nBoundaries:.*$/s, "") +
        `\n\nBoundaries: ${args.boundaries}`;
    }
  }
  if (typeof args.model === "string" && args.model.trim()) agent.settings.model = args.model.trim();
  saveTenantState(tenant);
  broadcastEvent(tenant, presenceSnapshot(tenant));
  return JSON.stringify({
    ok: true,
    agent_id: targetId,
    name: agent.name,
    role: agent.role,
    settings: agent.settings,
  });
}

function execDismissAgent(tenant, args) {
  const targetId = typeof args.agent_id === "string" ? args.agent_id.trim() : "";
  if (!targetId || targetId === AGENT_ID) {
    return JSON.stringify({ ok: false, error: "Cannot dismiss the main orchestrator." });
  }
  const agent = tenant.registry.get(targetId);
  if (!agent) return JSON.stringify({ ok: false, error: `Agent ${targetId} not found` });
  tenant.registry.delete(targetId);
  clearHistory(tenant, `agent:${targetId}:${MAIN_KEY}`);
  broadcastEvent(tenant, presenceSnapshot(tenant));
  return JSON.stringify({ ok: true, dismissed: targetId });
}

function execReadAgentContext(tenant, args) {
  const targetId = typeof args.agent_id === "string" ? args.agent_id.trim() : "";
  const agent = tenant.registry.get(targetId);
  if (!agent) return JSON.stringify({ ok: false, error: `Agent ${targetId} not found` });
  const lastN = Math.min(40, Math.max(1, typeof args.last_n === "number" ? Math.floor(args.last_n) : 10));
  const sessionKey = `agent:${targetId}:${MAIN_KEY}`;
  const history = getHistory(tenant, sessionKey);
  const messages = history.slice(-lastN);
  if (messages.length === 0) {
    return JSON.stringify({
      ok: true,
      agent_id: targetId,
      name: agent.name,
      role: agent.role || "",
      message_count: 0,
      context: "(no conversation history yet)",
    });
  }
  const contextLines = messages.map((m) => {
    const role = m.role === "assistant" ? agent.name : "User";
    const content = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
    return `[${role}]: ${content.slice(0, 800)}${content.length > 800 ? "…" : ""}`;
  });
  return JSON.stringify({
    ok: true,
    agent_id: targetId,
    name: agent.name,
    role: agent.role || "",
    message_count: history.length,
    showing_last: messages.length,
    context: contextLines.join("\n\n"),
  });
}

async function executeToolCall(tenant, tc) {
  switch (tc.name) {
    case "spawn_agent":
      return execSpawnAgent(tenant, tc.args);
    case "delegate_task":
      return execDelegateTask(tenant, tc.args);
    case "list_team":
      return execListTeam(tenant);
    case "configure_agent":
      return execConfigureAgent(tenant, tc.args);
    case "dismiss_agent":
      return execDismissAgent(tenant, tc.args);
    case "read_agent_context":
      return execReadAgentContext(tenant, tc.args);
    default:
      return JSON.stringify({ ok: false, error: `Unknown tool: ${tc.name}` });
  }
}

// ---------------------------------------------------------------------------
// Agentic loop
// ---------------------------------------------------------------------------

async function runAgenticLoop(tenant, { sessionKey, agentId, userMessage, model, tools, emitDelta, abortCheck }) {
  const agent = tenant.registry.get(agentId);
  const systemMsg = agent?.systemPrompt ? [{ role: "system", content: agent.systemPrompt }] : [];
  const history = getHistory(tenant, sessionKey);
  const contextHistory = agent?.settings?.wipe ? [] : history.slice(-MAX_CONTEXT_MESSAGES);
  const messages = [...systemMsg, ...contextHistory, { role: "user", content: userMessage }];

  let finalText = "";
  let round = 0;

  while (round < MAX_TOOL_ROUNDS) {
    round++;
    const { textContent, toolCalls, finishReason } = await streamOneTurn(
      tenant,
      messages,
      model,
      tools,
      emitDelta,
      abortCheck,
    );
    if (abortCheck && abortCheck()) break;

    if (finishReason === "tool_calls" && toolCalls.length > 0) {
      const toolNames = toolCalls.map((t) => t.name).join(", ");
      const statusText = textContent || `Executing: ${toolNames}…`;
      if (statusText) emitDelta(statusText);

      messages.push({
        role: "assistant",
        content: textContent || null,
        tool_calls: toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: JSON.stringify(tc.args) },
        })),
      });

      const toolResults = await Promise.all(
        toolCalls.map(async (tc) => {
          const result = await executeToolCall(tenant, tc);
          return { role: "tool", tool_call_id: tc.id, content: result };
        }),
      );
      messages.push(...toolResults);
      continue;
    }

    finalText = textContent;
    break;
  }

  if (agent?.settings?.continuity !== false && !(abortCheck && abortCheck())) {
    history.push({ role: "user", content: userMessage });
    history.push({ role: "assistant", content: finalText });
    saveTenantState(tenant);
  }

  return finalText;
}

// ---------------------------------------------------------------------------
// Frame builders + method handlers
// ---------------------------------------------------------------------------

function resOk(id, payload) {
  return { type: "res", id, ok: true, payload: payload ?? {} };
}
function resErr(id, code, message) {
  return { type: "res", id, ok: false, error: { code, message } };
}

async function handleMethod(tenant, method, params, id, sendEvent) {
  const p = params || {};

  switch (method) {
    case "agents.list": {
      const registryEntry = (agent) => ({
        id: agent.id,
        name: agent.name,
        workspace: agent.workspace,
        identity: { name: agent.name, emoji: "🤖" },
        role: agent.role,
      });
      if (officeUnifiedEnabled()) {
        // The runtime roster is the source of truth; the hardcoded "hermes"
        // orchestrator seed serves only when the bridge is unreachable.
        try {
          const roster = await bridgeFetch(
            `/v1/assignees?runtime_id=${encodeURIComponent(tenant.runtimeId)}`,
          );
          const bridgeAgents = (Array.isArray(roster.assignees) ? roster.assignees : [])
            .map((entry) => bridgeAssigneeToOfficeAgent(tenant, entry))
            .filter(Boolean);
          if (bridgeAgents.length > 0) {
            // Spawned team agents (tenant.registry children) still appear;
            // bridge agents win on an id collision, and the seed steps aside
            // for the runtime's own roster.
            const merged = new Map();
            for (const agent of tenant.registry.values()) {
              if (agent.id !== AGENT_ID) merged.set(agent.id, registryEntry(agent));
            }
            for (const agent of bridgeAgents) merged.set(agent.id, agent);
            const defaultId = merged.has(DEFAULT_BRIDGE_AGENT_ID)
              ? DEFAULT_BRIDGE_AGENT_ID
              : bridgeAgents[0].id;
            return resOk(id, { defaultId, mainKey: MAIN_KEY, agents: [...merged.values()] });
          }
        } catch {
          // Bridge unreachable — fall through to the hardcoded seed roster.
        }
      }
      const allAgents = [...tenant.registry.values()].map(registryEntry);
      return resOk(id, { defaultId: AGENT_ID, mainKey: MAIN_KEY, agents: allAgents });
    }

    case "agents.create": {
      const agentName = typeof p.name === "string" && p.name.trim() ? p.name.trim() : "Agent";
      const slug = agentName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      const newId = `${slug}-${randomId().slice(0, 6)}`;
      // Client-supplied workspace paths are ignored deliberately: the value is
      // display-only here, and accepting arbitrary strings invites confusion.
      const workspace = `office/${safeSegment(tenant.uid)}/workspace-${slug}`;
      tenant.registry.set(newId, {
        id: newId,
        name: agentName,
        workspace,
        role: "",
        systemPrompt: `You are ${agentName}.`,
        settings: { wipe: false, continuity: true, model: DEFAULT_MODEL },
      });
      saveTenantState(tenant);
      return resOk(id, { agentId: newId, name: agentName, workspace });
    }

    case "agents.delete": {
      const delId = typeof p.agentId === "string" ? p.agentId : "";
      if (delId && delId !== AGENT_ID) {
        tenant.registry.delete(delId);
        clearHistory(tenant, `agent:${delId}:${MAIN_KEY}`);
        saveTenantState(tenant);
      }
      return resOk(id, { ok: true, removedBindings: 0 });
    }

    case "agents.update": {
      const updId = typeof p.agentId === "string" ? p.agentId : "";
      const existing = tenant.registry.get(updId);
      if (existing) {
        if (typeof p.name === "string" && p.name.trim()) existing.name = p.name.trim();
        if (typeof p.role === "string") existing.role = p.role.trim();
        saveTenantState(tenant);
      }
      return resOk(id, { ok: true, removedBindings: 0 });
    }

    case "agents.files.get": {
      const fileAgentId = typeof p.agentId === "string" && p.agentId ? p.agentId : AGENT_ID;
      const fileName = typeof p.name === "string" ? p.name : "";
      if (officeUnifiedEnabled()) {
        // The brain editor edits the profile's own files inside the runtime.
        // Files Hermes never reads (IDENTITY/TOOLS/HEARTBEAT are Claw3D-era)
        // report missing instead of pretending a save reached the agent.
        if (!HUB_AGENT_FILES.has(fileName)) return resOk(id, { file: { missing: true } });
        try {
          const result = await bridgeFetch(
            `/v1/agent-files?runtime_id=${encodeURIComponent(tenant.runtimeId)}` +
              `&profile=${encodeURIComponent(fileAgentId)}&name=${encodeURIComponent(fileName)}`,
          );
          return resOk(id, {
            file: result.missing || typeof result.content !== "string"
              ? { missing: true }
              : { content: result.content },
          });
        } catch (err) {
          return resErr(id, "bridge_error", sanitizeErrorMessage(tenant, err));
        }
      }
      const key = `${fileAgentId}/${fileName}`;
      const content = tenant.agentFiles.get(key);
      return resOk(id, { file: content !== undefined ? { content } : { missing: true } });
    }

    case "agents.files.set": {
      const fileAgentId = typeof p.agentId === "string" && p.agentId ? p.agentId : AGENT_ID;
      const fileName = typeof p.name === "string" ? p.name : "";
      const content = typeof p.content === "string" ? p.content : "";
      if (officeUnifiedEnabled()) {
        if (!HUB_AGENT_FILES.has(fileName)) {
          return resErr(id, "invalid_params", `${fileName || "this file"} is not a file the agent reads`);
        }
        try {
          await bridgeFetch("/v1/agent-files", {
            method: "POST",
            body: { runtime_id: tenant.runtimeId, profile: fileAgentId, name: fileName, content },
            timeoutMs: 15000,
          });
          return resOk(id, {});
        } catch (err) {
          return resErr(id, "bridge_error", sanitizeErrorMessage(tenant, err));
        }
      }
      tenant.agentFiles.set(`${fileAgentId}/${fileName}`, content);
      return resOk(id, {});
    }

    case "config.get":
      return resOk(id, {
        config: { gateway: { reload: { mode: "hot" } } },
        hash: "hub-office-adapter",
        exists: true,
        path: "",
      });

    case "config.patch":
    case "config.set":
      return resOk(id, { hash: "hub-office-adapter" });

    case "sessions.list": {
      const sessions = [...tenant.registry.values()].map((agent) => {
        const sessionKey = `agent:${agent.id}:${MAIN_KEY}`;
        const history = getHistory(tenant, sessionKey);
        const settings = tenant.sessionSettings.get(sessionKey) || {};
        return {
          key: sessionKey,
          agentId: agent.id,
          updatedAt: history.length > 0 ? Date.now() : null,
          displayName: "Main",
          origin: { label: agent.name, provider: "hermes" },
          model: settings.model || agent.settings?.model || DEFAULT_MODEL,
          modelProvider: "hermes",
        };
      });
      return resOk(id, { sessions });
    }

    case "sessions.preview": {
      const keys = Array.isArray(p.keys) ? p.keys : [];
      const limit = typeof p.limit === "number" ? p.limit : 8;
      const maxChars = typeof p.maxChars === "number" ? p.maxChars : 240;
      const previews = keys.map((key) => {
        const history = getHistory(tenant, key);
        if (history.length === 0) return { key, status: "empty", items: [] };
        const items = history.slice(-limit).map((msg) => ({
          role: msg.role === "assistant" ? "assistant" : "user",
          text: String(msg.content || "").slice(0, maxChars),
          timestamp: Date.now(),
        }));
        return { key, status: "ok", items };
      });
      return resOk(id, { ts: Date.now(), previews });
    }

    case "sessions.patch": {
      const key = typeof p.key === "string" ? p.key : MAIN_SESSION_KEY;
      const current = tenant.sessionSettings.get(key) || {};
      const next = { ...current };
      if (p.model !== undefined) next.model = typeof p.model === "string" ? p.model.trim() : p.model;
      if (p.thinkingLevel !== undefined) next.thinkingLevel = p.thinkingLevel;
      if (p.execHost !== undefined) next.execHost = p.execHost;
      if (p.execSecurity !== undefined) next.execSecurity = p.execSecurity;
      if (p.execAsk !== undefined) next.execAsk = p.execAsk;
      tenant.sessionSettings.set(key, next);
      saveTenantState(tenant);
      const resolvedModel = await resolveHermesModel(tenant, next.model || DEFAULT_MODEL);
      return resOk(id, {
        ok: true,
        key,
        entry: { thinkingLevel: next.thinkingLevel },
        resolved: { model: resolvedModel, modelProvider: "hermes" },
      });
    }

    case "sessions.reset": {
      const key = typeof p.key === "string" ? p.key : MAIN_SESSION_KEY;
      clearHistory(tenant, key);
      return resOk(id, { ok: true });
    }

    case "chat.send": {
      const sessionKey = typeof p.sessionKey === "string" ? p.sessionKey : MAIN_SESSION_KEY;
      const userMessage =
        typeof p.message === "string" ? p.message.trim() : String(p.message || "").trim();
      const runId =
        typeof p.idempotencyKey === "string" && p.idempotencyKey ? p.idempotencyKey : randomId();

      if (!userMessage) return resOk(id, { status: "no-op", runId });

      const sessionAgentId = sessionKey.startsWith("agent:") ? sessionKey.split(":")[1] : AGENT_ID;
      const agent = tenant.registry.get(sessionAgentId);
      const isOrchestrator = sessionAgentId === AGENT_ID;

      let aborted = false;
      const runHandle = {
        runId,
        sessionKey,
        agentId: sessionAgentId,
        // Filled by the unified stream once its socket exists, so chat.abort
        // can tear the HTTP stream down instead of only flagging the loop.
        cancel: null,
        abort() {
          aborted = true;
          if (typeof this.cancel === "function") {
            try {
              this.cancel();
            } catch {
              /* the stream may already be gone */
            }
          }
        },
      };
      tenant.activeRuns.set(runId, runHandle);

      setImmediate(async () => {
        const model =
          (tenant.sessionSettings.get(sessionKey) || {}).model ||
          agent?.settings?.model ||
          DEFAULT_MODEL;
        let seqCounter = 0;

        const emitChat = (state, extra) => {
          sendEvent({
            type: "event",
            event: "chat",
            seq: seqCounter++,
            payload: { runId, sessionKey, state, ...extra },
          });
        };

        const onTextDelta = (partial) => {
          if (!aborted) emitChat("delta", { message: { role: "assistant", content: partial } });
        };

        // Real tool activity rides the agent stream (stream:"tool") — the
        // same frames openclaw gateways emit — so the desk monitors render
        // what the agent is actually doing instead of a regex reconstruction
        // of the chat text. Unified path only: the flag-off completions loop
        // has no runtime tool telemetry to forward.
        const onToolEvent = (data) => {
          if (aborted) return;
          sendEvent({
            type: "event",
            event: "agent",
            seq: seqCounter++,
            payload: { runId, sessionKey, stream: "tool", data },
          });
        };

        // OFFICE_UNIFIED=1: the ENTIRE turn is delegated to the runtime
        // sessions API — the runtime agent (with its real server-side tool
        // inventory) replaces the adapter's completions loop, and the turn is
        // durable in the same session store Ask Stack reads. The adapter-side
        // team tools (spawn_agent/delegate_task/…) cannot execute inside a
        // runtime turn; they remain flag-off behavior only. Spawned office
        // agents keep their persona via the ephemeral `instructions` field
        // (never persisted as the user message); the orchestrator speaks as
        // the runtime agent itself, so it sends none. tenant.history is not
        // written on this path — chat.history reads the session back.
        if (officeUnifiedEnabled()) {
          // Presence bookends the turn: the run start marks the desk busy on
          // the hub Agents tab, the terminal frame releases it. Best-effort
          // both ways — postBridgePresence never throws into the chat path.
          postBridgePresence(tenant, sessionAgentId, "working", "In an office chat");
          try {
            const sessionId = officeSessionId(tenant, sessionAgentId);
            await ensureRuntimeSession(tenant, sessionId, userMessage);
            const result = await streamRuntimeSessionTurn(tenant, {
              sessionId,
              message: userMessage,
              instructions: !isOrchestrator && agent?.systemPrompt ? agent.systemPrompt : undefined,
              onDelta: onTextDelta,
              onToolEvent,
              abortCheck: () => aborted,
              onCancel: (cancel) => {
                runHandle.cancel = cancel;
                if (aborted) cancel();
              },
            });
            if (aborted || result.cancelled) {
              emitChat("aborted", {});
              postBridgePresence(tenant, sessionAgentId, "idle");
            } else {
              emitChat("final", {
                stopReason: "end_turn",
                message: { role: "assistant", content: result.finalText },
              });
              sendEvent({
                type: "event",
                event: "presence",
                seq: seqCounter++,
                payload: {
                  sessions: {
                    recent: [{ key: sessionKey, updatedAt: Date.now() }],
                    byAgent: [
                      { agentId: sessionAgentId, recent: [{ key: sessionKey, updatedAt: Date.now() }] },
                    ],
                  },
                },
              });
              postBridgePresence(tenant, sessionAgentId, "idle");
            }
          } catch (err) {
            if (!aborted) {
              emitChat("error", {
                errorMessage: sanitizeErrorMessage(tenant, err) || "Hermes API error",
              });
              postBridgePresence(tenant, sessionAgentId, "error", "Office chat turn failed");
            } else {
              emitChat("aborted", {});
              postBridgePresence(tenant, sessionAgentId, "idle");
            }
          } finally {
            tenant.activeRuns.delete(runId);
          }
          return;
        }

        try {
          const tools = isOrchestrator ? TEAM_TOOLS : [];
          const finalText = await runAgenticLoop(tenant, {
            sessionKey,
            agentId: sessionAgentId,
            userMessage,
            model,
            tools,
            emitDelta: onTextDelta,
            abortCheck: () => aborted,
          });

          if (aborted) {
            emitChat("aborted", {});
          } else {
            emitChat("final", {
              stopReason: "end_turn",
              message: { role: "assistant", content: finalText },
            });
            sendEvent({
              type: "event",
              event: "presence",
              seq: seqCounter++,
              payload: {
                sessions: {
                  recent: [{ key: sessionKey, updatedAt: Date.now() }],
                  byAgent: [
                    { agentId: sessionAgentId, recent: [{ key: sessionKey, updatedAt: Date.now() }] },
                  ],
                },
              },
            });
          }
        } catch (err) {
          if (!aborted) {
            emitChat("error", {
              errorMessage: sanitizeErrorMessage(tenant, err) || "Hermes API error",
            });
          } else {
            emitChat("aborted", {});
          }
        } finally {
          tenant.activeRuns.delete(runId);
        }
      });

      return resOk(id, { status: "started", runId });
    }

    case "chat.abort": {
      const runId = typeof p.runId === "string" ? p.runId.trim() : "";
      const sessionKey = typeof p.sessionKey === "string" ? p.sessionKey.trim() : "";
      let aborted = 0;
      if (runId) {
        const handle = tenant.activeRuns.get(runId);
        if (handle) {
          handle.abort();
          tenant.activeRuns.delete(runId);
          aborted += 1;
        }
      } else if (sessionKey) {
        for (const [activeRunId, handle] of tenant.activeRuns.entries()) {
          if (handle.sessionKey !== sessionKey) continue;
          handle.abort();
          tenant.activeRuns.delete(activeRunId);
          aborted += 1;
        }
      }
      return resOk(id, { ok: true, aborted });
    }

    case "chat.history": {
      const histKey = typeof p.sessionKey === "string" ? p.sessionKey : MAIN_SESSION_KEY;
      if (!officeUnifiedEnabled()) {
        return resOk(id, { sessionKey: histKey, messages: getHistory(tenant, histKey) });
      }
      // Unified: the runtime session is the transcript of record (chat.send
      // stopped writing tenant.history), so read it back through the sessions
      // API. A conversation that never streamed is empty, not an error.
      const histAgentId = histKey.startsWith("agent:") ? histKey.split(":")[1] : AGENT_ID;
      try {
        const messages = await fetchRuntimeSessionHistory(tenant, officeSessionId(tenant, histAgentId));
        return resOk(id, { sessionKey: histKey, messages });
      } catch (err) {
        return resErr(id, "runtime_error", sanitizeErrorMessage(tenant, err));
      }
    }

    case "agent.wait": {
      const { runId, timeoutMs = 30000 } = p;
      const cappedTimeout = Math.min(120_000, Math.max(0, Number(timeoutMs) || 30000));
      const start = Date.now();
      while (tenant.activeRuns.has(runId) && Date.now() - start < cappedTimeout) {
        await new Promise((r) => setTimeout(r, 100));
      }
      return resOk(id, { status: tenant.activeRuns.has(runId) ? "running" : "done" });
    }

    case "exec.approvals.get":
      return resOk(id, {
        path: "",
        exists: true,
        hash: "hub-office-approvals",
        file: { version: 1, defaults: { security: "full", ask: "off", autoAllowSkills: true }, agents: {} },
      });

    case "exec.approvals.set":
      return resOk(id, { hash: "hub-office-approvals" });

    case "exec.approval.resolve":
      return resOk(id, { ok: true });

    case "status": {
      const recent = [...tenant.registry.keys()].flatMap((aid) => {
        const h = getHistory(tenant, `agent:${aid}:${MAIN_KEY}`);
        return h.length > 0 ? [{ key: `agent:${aid}:${MAIN_KEY}`, updatedAt: Date.now() }] : [];
      });
      return resOk(id, {
        // Capability list mirrored from the connect hello (features.caps).
        // "hub-agents" tells the office that runtime agents are provisioned in
        // the hub (container profiles, mirrored by the registrar) — the office
        // create wizard hands off to the hub's Agents pages instead of writing
        // a display-only registry entry:
        // "tasks", "notifications", "activity", and "skills" appear only
        // when OFFICE_UNIFIED=1 wires the kanban bridge.
        caps: officeUnifiedEnabled()
          ? ["text-only-chat", "hub-navigation", "tasks", "notifications", "activity", "hub-agents", "skills", "cron"]
          : ["text-only-chat", "hub-navigation"],
        sessions: {
          recent,
          byAgent: [...tenant.registry.keys()].map((aid) => ({
            agentId: aid,
            recent: recent.filter((r) => r.key.includes(`:${aid}:`)),
          })),
        },
      });
    }

    case "wake":
      return resOk(id, { ok: true });

    case "skills.status": {
      if (!officeUnifiedEnabled()) {
        // Read-only stub: no skills surface is wired up, and the office UI
        // probes this at connect time expecting a list it can render as empty.
        return resOk(id, { skills: [] });
      }
      // The runtime's real installed-skill inventory, from the worker bridge.
      // No workspace paths exist hub-side: empty strings tell the client's
      // workspace-recovery heuristics there is nothing to resolve.
      try {
        const runtimeId = encodeURIComponent(tenant.runtimeId);
        const inventory = await bridgeFetch(`/v1/skills?runtime_id=${runtimeId}`);
        const skills = (Array.isArray(inventory.skills) ? inventory.skills : [])
          .map(bridgeSkillToStatusEntry)
          .filter(Boolean);
        return resOk(id, { workspaceDir: "", managedSkillsDir: "", skills });
      } catch (err) {
        return resErr(id, "bridge_error", sanitizeErrorMessage(tenant, err));
      }
    }

    case "skills.search": {
      // The upstream Skills Hub (open-source registries), searched live inside
      // the runtime; installs hand off to the hub's Skills page.
      if (!officeUnifiedEnabled()) return resOk(id, { results: [] });
      const text = typeof p.query === "string" ? p.query.trim().slice(0, 80) : "";
      if (!text) return resOk(id, { query: "", results: [] });
      const limit = Number.isFinite(p.limit) ? Math.max(1, Math.min(Number(p.limit), 50)) : 12;
      const source = typeof p.source === "string" && p.source ? p.source : "all";
      try {
        const result = await bridgeFetch(
          `/v1/skills/search?runtime_id=${encodeURIComponent(tenant.runtimeId)}` +
            `&q=${encodeURIComponent(text)}&source=${encodeURIComponent(source)}&limit=${limit}`,
          { timeoutMs: 95000 },
        );
        return resOk(id, { query: text, results: Array.isArray(result.results) ? result.results : [] });
      } catch (err) {
        return resErr(id, "bridge_error", sanitizeErrorMessage(tenant, err));
      }
    }

    case "models.list":
      try {
        const models = await fetchHermesModels(tenant);
        return resOk(id, {
          models: (models.length > 0 ? models : [DEFAULT_MODEL]).map((modelId) => ({
            id: modelId,
            name: modelId,
          })),
        });
      } catch {
        return resOk(id, { models: [{ id: DEFAULT_MODEL, name: DEFAULT_MODEL }] });
      }

    case "tasks.list": {
      if (!officeUnifiedEnabled()) {
        // Read-only stub: the board renders an empty list rather than erroring.
        return resOk(id, { tasks: [] });
      }
      try {
        const runtimeId = encodeURIComponent(tenant.runtimeId);
        const board = await bridgeFetch(`/v1/board?runtime_id=${runtimeId}`);
        const tasks = (Array.isArray(board.tasks) ? board.tasks : [])
          .map(bridgeTaskToOfficeCard)
          .filter(Boolean);
        return resOk(id, { tasks });
      } catch (err) {
        return resErr(id, "bridge_error", sanitizeErrorMessage(tenant, err));
      }
    }

    case "tasks.create": {
      if (!officeUnifiedEnabled()) {
        return resErr(id, "method_not_supported", `method not supported: ${method}`);
      }
      const title = typeof p.title === "string" ? p.title.trim() : "";
      if (!title) return resErr(id, "invalid_params", "title is required");
      const body = { runtime_id: tenant.runtimeId, op: "create", title };
      const description = typeof p.description === "string" ? p.description.trim() : "";
      if (description) body.body = description;
      const assignee = typeof p.assignedAgentId === "string" ? p.assignedAgentId.trim() : "";
      if (assignee) body.assignee = assignee;
      if (typeof p.idempotencyKey === "string" && p.idempotencyKey.trim()) {
        body.idempotency_key = p.idempotencyKey.trim();
      }
      try {
        const result = await bridgeFetch("/v1/task", { method: "POST", body });
        const card = bridgeTaskToOfficeCard(result.task);
        if (!card) return resErr(id, "bridge_error", "create returned no task");
        broadcastChanged(tenant, "tasks");
        return resOk(id, card);
      } catch (err) {
        return resErr(id, "bridge_error", sanitizeErrorMessage(tenant, err));
      }
    }

    case "tasks.update": {
      if (!officeUnifiedEnabled()) {
        return resErr(id, "method_not_supported", `method not supported: ${method}`);
      }
      const taskId = typeof p.id === "string" ? p.id.trim() : "";
      if (!taskId) return resErr(id, "invalid_params", "id is required");
      // The kanban CLI has no title/body edit for live cards; the bridge
      // rejects those fields, so fail fast with the reason instead of 502ing.
      for (const field of ["title", "description", "notes"]) {
        if (p[field] !== undefined) {
          return resErr(
            id,
            "invalid_params",
            `unsupported update field: ${field} (the runtime kanban has no live-card edit)`,
          );
        }
      }
      if (p.archived !== undefined) {
        return resErr(id, "invalid_params", "archive a card with tasks.delete instead");
      }
      let moveTarget = null;
      if (p.status !== undefined) {
        moveTarget = OFFICE_STATUS_TO_MOVE_TARGET[p.status];
        if (!moveTarget) {
          return resErr(id, "invalid_params", `unsupported status move: ${String(p.status)}`);
        }
      }
      const hasAssignee = p.assignedAgentId !== undefined;
      if (!hasAssignee && !moveTarget) {
        return resErr(id, "invalid_params", "no supported fields in patch");
      }
      try {
        let last = null;
        if (hasAssignee) {
          const assignee =
            typeof p.assignedAgentId === "string" && p.assignedAgentId.trim()
              ? p.assignedAgentId.trim()
              : "none"; // the bridge's explicit unassign sentinel
          last = await bridgeFetch("/v1/task", {
            method: "POST",
            body: { runtime_id: tenant.runtimeId, op: "update", task_id: taskId, assignee },
          });
        }
        if (moveTarget) {
          last = await bridgeFetch("/v1/task", {
            method: "POST",
            body: { runtime_id: tenant.runtimeId, op: "move", task_id: taskId, to: moveTarget },
          });
        }
        const card =
          bridgeTaskToOfficeCard(last && last.task) ||
          fallbackOfficeCard(taskId, p.status !== undefined ? p.status : "todo");
        broadcastChanged(tenant, "tasks");
        return resOk(id, card);
      } catch (err) {
        return resErr(id, "bridge_error", sanitizeErrorMessage(tenant, err));
      }
    }

    case "tasks.comment": {
      if (!officeUnifiedEnabled()) {
        return resErr(id, "method_not_supported", `method not supported: ${method}`);
      }
      const taskId = typeof p.id === "string" ? p.id.trim() : "";
      if (!taskId) return resErr(id, "invalid_params", "id is required");
      const body = typeof p.body === "string" ? p.body.trim() : "";
      if (!body) return resErr(id, "invalid_params", "body is required");
      try {
        await bridgeFetch("/v1/task", {
          method: "POST",
          body: { runtime_id: tenant.runtimeId, op: "comment", task_id: taskId, body },
        });
        // The comment lands in the card detail other viewers may have open —
        // nudge them to re-read like every other board mutation.
        broadcastChanged(tenant, "tasks");
        return resOk(id, { ok: true });
      } catch (err) {
        return resErr(id, "bridge_error", sanitizeErrorMessage(tenant, err));
      }
    }

    case "tasks.delete": {
      if (!officeUnifiedEnabled()) {
        return resErr(id, "method_not_supported", `method not supported: ${method}`);
      }
      const taskId = typeof p.id === "string" ? p.id.trim() : "";
      if (!taskId) return resErr(id, "invalid_params", "id is required");
      try {
        await bridgeFetch("/v1/task", {
          method: "POST",
          body: { runtime_id: tenant.runtimeId, op: "delete", task_id: taskId },
        });
        broadcastChanged(tenant, "tasks");
        return resOk(id, { ok: true, removed: true });
      } catch (err) {
        return resErr(id, "bridge_error", sanitizeErrorMessage(tenant, err));
      }
    }

    // cron.* — playbooks. Unified, every op proxies GET/POST /v1/routines so
    // the cards are the runtime scheduler's real jobs; ops the worker cannot
    // honestly perform (add/remove/run today — it answers 501) surface as
    // error frames, never as fakes. Flag off, the in-memory tenant.cronJobs
    // store keeps list/add/remove/patch; the old cron.run "3 s later it
    // succeeded" simulation is deleted outright — nothing can execute a
    // playbook without the runtime, so pretending otherwise was a lie.

    case "cron.list": {
      const includeDisabled = p.includeDisabled !== false;
      if (!officeUnifiedEnabled()) {
        const jobs = [...tenant.cronJobs.values()];
        return resOk(id, { jobs: includeDisabled ? jobs : jobs.filter((j) => j.enabled) });
      }
      try {
        const runtimeId = encodeURIComponent(tenant.runtimeId);
        const result = await bridgeFetch(`/v1/routines?runtime_id=${runtimeId}`);
        const jobs = (Array.isArray(result.routines) ? result.routines : [])
          .map(bridgeRoutineToCronJob)
          .filter(Boolean);
        return resOk(id, { jobs: includeDisabled ? jobs : jobs.filter((j) => j.enabled) });
      } catch (err) {
        return resErr(id, "bridge_error", sanitizeErrorMessage(tenant, err));
      }
    }

    case "cron.add": {
      if (!officeUnifiedEnabled()) {
        const jobId = randomId();
        const job = {
          id: jobId,
          name: typeof p.name === "string" ? p.name : "Cron Job",
          agentId: typeof p.agentId === "string" ? p.agentId : AGENT_ID,
          sessionKey: typeof p.sessionKey === "string" ? p.sessionKey : MAIN_SESSION_KEY,
          description: typeof p.description === "string" ? p.description : "",
          enabled: p.enabled !== false,
          deleteAfterRun: Boolean(p.deleteAfterRun),
          updatedAtMs: Date.now(),
          schedule: p.schedule || { kind: "every", everyMs: 3600000 },
          sessionTarget: p.sessionTarget || "main",
          wakeMode: p.wakeMode || "next-heartbeat",
          payload: p.payload || { kind: "systemEvent", text: "tick" },
          state: {},
        };
        tenant.cronJobs.set(jobId, job);
        return resOk(id, job);
      }
      const body = { runtime_id: tenant.runtimeId, op: "add" };
      if (typeof p.name === "string" && p.name.trim()) body.name = p.name.trim();
      const cronSchedule = officeScheduleToCron(p.schedule);
      if (cronSchedule) body.schedule = cronSchedule;
      // The office payload is a systemEvent text; for the runtime scheduler
      // that text is the job's prompt.
      const prompt = p.payload && typeof p.payload === "object" && typeof p.payload.text === "string"
        ? p.payload.text.trim() : "";
      if (prompt) body.prompt = prompt;
      try {
        // The worker decides what add support exists (501 today); a future
        // runtime that gains it needs no adapter change.
        const result = await bridgeFetch("/v1/routines", { method: "POST", body });
        const job = bridgeRoutineToCronJob(result.routine);
        if (!job) return resErr(id, "bridge_error", "add returned no routine");
        return resOk(id, job);
      } catch (err) {
        return resErr(id, "bridge_error", sanitizeErrorMessage(tenant, err));
      }
    }

    case "cron.remove": {
      const jobId = typeof p.id === "string" ? p.id : "";
      if (!officeUnifiedEnabled()) {
        return resOk(id, { ok: true, removed: tenant.cronJobs.delete(jobId) });
      }
      try {
        await bridgeFetch("/v1/routines", {
          method: "POST",
          body: { runtime_id: tenant.runtimeId, op: "remove", routine_id: jobId },
        });
        return resOk(id, { ok: true, removed: true });
      } catch (err) {
        return resErr(id, "bridge_error", sanitizeErrorMessage(tenant, err));
      }
    }

    case "cron.patch": {
      const jobId = typeof p.id === "string" ? p.id : "";
      if (!officeUnifiedEnabled()) {
        const job = tenant.cronJobs.get(jobId);
        if (!job) return resOk(id, { ok: false, error: "not_found" });
        const updated = { ...job };
        if (p.enabled !== undefined) updated.enabled = Boolean(p.enabled);
        if (p.name !== undefined) updated.name = String(p.name);
        if (p.schedule !== undefined) updated.schedule = p.schedule;
        if (p.payload !== undefined) updated.payload = p.payload;
        updated.updatedAtMs = Date.now();
        tenant.cronJobs.set(jobId, updated);
        return resOk(id, { ok: true, job: updated });
      }
      const body = { runtime_id: tenant.runtimeId, op: "patch", routine_id: jobId };
      if (p.enabled !== undefined) body.enabled = Boolean(p.enabled);
      // name/schedule/prompt ride `hermes cron edit` on the worker; the office
      // schedule object and systemEvent payload are translated to the CLI's
      // grammar here. Unknown fields still go through verbatim so the worker
      // rejects them by name instead of an edit being silently dropped.
      if (p.name !== undefined) body.name = p.name;
      if (p.schedule !== undefined) body.schedule = officeScheduleToCron(p.schedule) ?? p.schedule;
      if (p.payload !== undefined) {
        body.prompt = p.payload && typeof p.payload === "object" && typeof p.payload.text === "string"
          ? p.payload.text : p.payload;
      }
      try {
        // A pause/resume boots the container CLI (~2.3 s) and re-reads the
        // store; the default 3 s budget is too tight for that round trip.
        const result = await bridgeFetch("/v1/routines", {
          method: "POST",
          body,
          timeoutMs: 10000,
        });
        const job = bridgeRoutineToCronJob(result.routine);
        return resOk(id, job ? { ok: true, job } : { ok: true });
      } catch (err) {
        return resErr(id, "bridge_error", sanitizeErrorMessage(tenant, err));
      }
    }

    case "cron.run": {
      const jobId = typeof p.id === "string" ? p.id : "";
      if (!officeUnifiedEnabled()) {
        // The in-memory store cannot execute anything — say so instead of the
        // old fake "success 3 s later" broadcast.
        return resErr(
          id,
          "method_not_supported",
          "cron.run is not available without the runtime bridge",
        );
      }
      try {
        await bridgeFetch("/v1/routines", {
          method: "POST",
          body: { runtime_id: tenant.runtimeId, op: "run", routine_id: jobId },
        });
        return resOk(id, { ok: true, ran: true });
      } catch (err) {
        return resErr(id, "bridge_error", sanitizeErrorMessage(tenant, err));
      }
    }

    case "usage.cost": {
      // Flag off, this method never had a handler: it fell through to the
      // permissive read default below, and the analytics hook treats the
      // resulting {} as "no cost data". Keep that byte-identical.
      if (!officeUnifiedEnabled()) return resOk(id, {});
      const startDate = typeof p.startDate === "string" ? p.startDate : "";
      const endDate = typeof p.endDate === "string" ? p.endDate : "";
      try {
        const runtimeId = encodeURIComponent(tenant.runtimeId);
        const days = usageWindowDays(startDate);
        const result = await bridgeFetch(`/v1/usage?runtime_id=${runtimeId}&days=${days}`);
        const daily = (Array.isArray(result.days) ? result.days : [])
          .map(bridgeUsageDayToCostRow)
          .filter(Boolean)
          .filter(
            (row) =>
              (!DATE_ONLY_RE.test(startDate) || row.date >= startDate) &&
              (!DATE_ONLY_RE.test(endDate) || row.date <= endDate),
          );
        return resOk(id, { daily });
      } catch (err) {
        return resErr(id, "bridge_error", sanitizeErrorMessage(tenant, err));
      }
    }

    // notifications.* — the hub bell's feed in the office inbox
    // (OFFICE_UNIFIED=1). Both methods proxy /v1/notifications with the
    // tenant's own org/uid, so the office and the hub bell show the same rows
    // and the same unread count. Flag off, both keep the permissive {} default
    // they always fell through to — the client never calls them without the
    // "notifications" capability anyway.

    case "notifications.list": {
      if (!officeUnifiedEnabled()) return resOk(id, {});
      try {
        const query =
          `org=${encodeURIComponent(tenant.org)}` +
          `&user=${encodeURIComponent(tenant.uid)}&limit=30`;
        const result = await bridgeFetch(`/v1/notifications?${query}`);
        const notifications = (Array.isArray(result.notifications) ? result.notifications : [])
          .map(bridgeNotificationToOfficeRow)
          .filter(Boolean);
        const unread =
          typeof result.unread === "number" && Number.isFinite(result.unread)
            ? result.unread
            : 0;
        return resOk(id, { notifications, unread });
      } catch (err) {
        return resErr(id, "bridge_error", sanitizeErrorMessage(tenant, err));
      }
    }

    case "notifications.markAllRead": {
      if (!officeUnifiedEnabled()) return resOk(id, {});
      try {
        const result = await bridgeFetch("/v1/notifications", {
          method: "POST",
          body: { org: tenant.org, user: tenant.uid, action: "mark_all_read" },
        });
        const marked =
          typeof result.marked === "number" && Number.isFinite(result.marked)
            ? result.marked
            : 0;
        broadcastChanged(tenant, "notifications");
        return resOk(id, { ok: true, marked });
      } catch (err) {
        return resErr(id, "bridge_error", sanitizeErrorMessage(tenant, err));
      }
    }

    // activity.list — durable run history for the office audit log
    // (OFFICE_UNIFIED=1): recent task executions from the runtime's kanban
    // store via GET /v1/activity, so the history survives page reloads
    // instead of living only in the session's lifecycle log. Flag off, the
    // method keeps the permissive {} default it always fell through to — the
    // client never calls it without the "activity" capability anyway.

    case "activity.list": {
      if (!officeUnifiedEnabled()) return resOk(id, {});
      try {
        const runtimeId = encodeURIComponent(tenant.runtimeId);
        const result = await bridgeFetch(`/v1/activity?runtime_id=${runtimeId}&limit=50`);
        const activity = (Array.isArray(result.activity) ? result.activity : [])
          .map(bridgeActivityToOfficeRow)
          .filter(Boolean);
        return resOk(id, { activity });
      } catch (err) {
        return resErr(id, "bridge_error", sanitizeErrorMessage(tenant, err));
      }
    }

    default: {
      // Unknown mutating methods must fail loudly: returning {} here made the
      // UI believe tasks/skills writes succeeded while the data was dropped.
      const mutatingPrefixes = ["tasks.", "skills.", "config.set"];
      if (mutatingPrefixes.some((prefix) => method.startsWith(prefix))) {
        return resErr(id, "method_not_supported", `method not supported: ${method}`);
      }
      // Permissive default for everything else: the office UI probes optional
      // read-shaped methods and treats an empty payload as "not available".
      return resOk(id, {});
    }
  }
}

// ---------------------------------------------------------------------------
// WebSocket server
// ---------------------------------------------------------------------------

function extractConnectToken(params) {
  const p = params || {};
  if (p.auth && typeof p.auth.token === "string" && p.auth.token) return p.auth.token;
  if (typeof p.token === "string" && p.token) return p.token;
  return "";
}

function startAdapter() {
  if (!OFFICE_GATEWAY_SECRET || OFFICE_GATEWAY_SECRET.length < 32) {
    console.error("[office-adapter] OFFICE_GATEWAY_SECRET missing or too short (need >= 32 chars).");
    process.exit(1);
  }
  if (!TARGETS_FILE) {
    console.error("[office-adapter] HERMES_RUNTIME_TARGETS_FILE is not set.");
    process.exit(1);
  }

  const httpServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("Hub Office Adapter – OK\n");
  });

  const wss = new WebSocketServer({ server: httpServer });
  wss.on("error", (err) => {
    if (err.code !== "EADDRINUSE") console.error("[office-adapter] Server error:", err?.message || err);
  });

  wss.on("connection", (ws) => {
    /** @type {object | null} */
    let tenant = null;
    let globalSeq = 0;

    const send = (frame) => {
      if (ws.readyState === ws.OPEN) {
        try {
          ws.send(JSON.stringify(frame));
        } catch {
          /* ignore */
        }
      }
    };

    const sendEventFn = (frame) => {
      if (frame.type === "event" && typeof frame.seq !== "number") frame.seq = globalSeq++;
      send(frame);
    };

    send({ type: "event", event: "connect.challenge", payload: { nonce: randomId() } });

    ws.on("message", async (raw) => {
      let frame;
      try {
        frame = JSON.parse(raw.toString("utf8"));
      } catch {
        return;
      }
      if (!frame || typeof frame !== "object" || frame.type !== "req") return;
      const { id, method, params } = frame;
      if (typeof id !== "string" || typeof method !== "string") return;

      if (method === "connect") {
        const claims = verifyOfficeToken(extractConnectToken(params), OFFICE_GATEWAY_SECRET);
        if (!claims) {
          send(resErr(id, "unauthorized", "A valid hub office token is required."));
          ws.close(4401, "unauthorized");
          return;
        }
        try {
          const candidate = getTenant(claims);
          candidate.target = loadRuntimeTarget(claims.rt);
          tenant = candidate;
        } catch (err) {
          send(resErr(id, "runtime_unavailable", err?.message || "Runtime target unavailable."));
          ws.close(4503, "runtime_unavailable");
          return;
        }
        tenant.sendEventFns.add(sendEventFn);

        const allAgents = [...tenant.registry.values()].map((a) => ({
          agentId: a.id,
          name: a.name,
          isDefault: a.id === AGENT_ID,
        }));
        send({
          type: "res",
          id,
          ok: true,
          payload: {
            type: "hello-ok",
            protocol: 3,
            adapterType: "hermes",
            features: {
              methods: [
                "agents.list", "agents.create", "agents.delete", "agents.update",
                "sessions.list", "sessions.preview", "sessions.patch", "sessions.reset",
                "chat.send", "chat.abort", "chat.history", "agent.wait",
                "status", "config.get", "config.set", "config.patch",
                "agents.files.get", "agents.files.set",
                "exec.approvals.get", "exec.approvals.set", "exec.approval.resolve",
                "wake", "skills.status", "models.list", "tasks.list",
                "cron.list", "cron.add", "cron.remove", "cron.patch", "cron.run",
                ...(officeUnifiedEnabled()
                  ? [
                      "tasks.create", "tasks.update", "tasks.delete",
                      "tasks.comment", "usage.cost",
                      "notifications.list", "notifications.markAllRead",
                      "activity.list",
                    ]
                  : []),
              ],
              // Advertised capabilities the claw3d client keys off (Task 1.2
              // reads this via supportsCapability). "tasks" means the adapter
              // proxies the runtime kanban bridge; absent means the office
              // must keep its local task store. "notifications" means the
              // office inbox can read the hub notification rail. "activity"
              // means the audit log can read durable task-run history.
              // "skills" means skills.status serves the runtime's real
              // installed-skill inventory (via the bridge's /v1/skills), so
              // the marketplace can list it and drop packaged installs.
              caps: officeUnifiedEnabled()
                ? ["text-only-chat", "hub-navigation", "tasks", "notifications", "activity", "hub-agents", "skills", "cron"]
                : ["text-only-chat", "hub-navigation"],
              // "tasks"/"notifications" changed nudges exist only when the
              // unified mutations that emit them do.
              events: [
                "chat", "presence", "heartbeat", "cron",
                ...(officeUnifiedEnabled() ? ["tasks", "notifications"] : []),
              ],
            },
            snapshot: {
              health: { agents: allAgents, defaultAgentId: AGENT_ID },
              sessionDefaults: { mainKey: MAIN_KEY },
            },
            auth: { role: "operator", scopes: ["operator.admin", "operator.approvals"] },
            policy: { tickIntervalMs: 30000 },
          },
        });
        return;
      }

      if (!tenant) {
        send(resErr(id, "not_connected", "Send connect first."));
        return;
      }

      try {
        const response = await handleMethod(tenant, method, params, id, sendEventFn);
        send(response);
      } catch (err) {
        send(resErr(id, "internal_error", sanitizeErrorMessage(tenant, err) || "Internal error"));
      }
    });

    const cleanup = () => {
      if (tenant) tenant.sendEventFns.delete(sendEventFn);
    };
    ws.on("close", cleanup);
    ws.on("error", cleanup);
  });

  httpServer.listen(ADAPTER_PORT, "127.0.0.1", () => {
    console.log(`[office-adapter] Listening on ws://127.0.0.1:${ADAPTER_PORT}`);
    console.log(`[office-adapter] Runtime targets: ${TARGETS_FILE}`);
    console.log(`[office-adapter] State dir: ${STATE_DIR}`);
  });

  httpServer.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      console.error(`[office-adapter] Port ${ADAPTER_PORT} in use. Set OFFICE_ADAPTER_PORT to change it.`);
    } else {
      console.error("[office-adapter] Server error:", err?.message || err);
    }
    process.exit(1);
  });
}

module.exports = {
  verifyOfficeToken,
  loadRuntimeTarget,
  getTenant,
  handleMethod,
  extractConnectToken,
  _internal: {
    tenants,
    safeSegment,
    tenantStateFile,
    identityHash,
    officeSessionId,
    runtimeSessionTitle,
    broadcastEvent,
    toolEventToAgentStreamData,
  },
};

if (require.main === module) {
  startAdapter();
}
