import "server-only";
import { approvalPartsByMessage } from "./approval-history";
import { createHash } from "node:crypto";
import { isSmokeConversationId } from "@/lib/chat-smoke";
import { describeConversationId, isOfficeConversation } from "@/lib/hermes/conversation-origin";
import { stripGoalTerminalStatus } from "@/lib/hermes/chat-command";
import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import type { RuntimeChatMessage } from "@/lib/hermes/chat-multimodal";
import type { HermesRuntimeConfig } from "@/lib/hermes/runtime-config";
import { profileScopedApiKey } from "@/lib/hermes/profile-api-key";
import type {
  ConversationSource,
  RuntimeConversationMessage,
  RuntimeConversationSummary,
  RuntimeWorkspaceMode,
} from "@/lib/hermes/runtime-queue";
import {
  parseRuntimeRunStatusSnapshot,
  type RuntimeRunStatusSnapshot,
} from "@/lib/hermes/runtime-run-status";

type RuntimeErrorBody = { error?: { message?: string } | string; detail?: string };
type RuntimeSession = {
  id?: unknown;
  last_active?: unknown;
  message_count?: unknown;
  preview?: unknown;
  source?: unknown;
  started_at?: unknown;
  title?: unknown;
};
type RuntimeMessage = { content?: unknown; id?: unknown; role?: unknown };
const RUNTIME_RUN_ID = /^run_[a-zA-Z0-9_-]{1,123}$/;
// Conversation-id origin helpers live in conversation-origin.ts (server-only-
// free so node --test can import them); re-exported here because this file owns
// the session-id scheme they parse.
export { describeConversationId, isOfficeConversation };
export class HermesRuntimeError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = "HermesRuntimeError";
  }
}

export function runtimeRunControlId(response: Response): string | null {
  if (response.headers.get("X-Hermes-Run-Control") !== "session-chat-v1") return null;
  const runId = response.headers.get("X-Hermes-Run-Id");
  return runId && RUNTIME_RUN_ID.test(runId) ? runId : null;
}

export async function getRuntimeChatRunStatus(input: {
  runId: string;
  signal?: AbortSignal;
  target: HermesRuntimeConfig;
}): Promise<RuntimeRunStatusSnapshot> {
  if (!RUNTIME_RUN_ID.test(input.runId)) {
    throw new HermesRuntimeError("Runtime returned an invalid run id.", 502);
  }
  const response = await runtimeFetch(
    input.target,
    `/v1/runs/${encodeURIComponent(input.runId)}`,
    { signal: input.signal },
  );
  if (!response.ok) throw await runtimeError(response);
  try {
    return parseRuntimeRunStatusSnapshot(await response.json());
  } catch (error) {
    throw new HermesRuntimeError(
      error instanceof Error ? error.message : "Runtime returned an invalid run status.",
      502,
    );
  }
}

export async function stopRuntimeChatRun(input: {
  runId: string;
  target: HermesRuntimeConfig;
  timeoutMs?: number;
}): Promise<{
  status: "cancelled" | "completed" | "failed" | "stopping";
  toolActivity: boolean;
}> {
  if (!RUNTIME_RUN_ID.test(input.runId)) {
    throw new HermesRuntimeError("Runtime returned an invalid run id.", 502);
  }
  const timeoutMs = input.timeoutMs ?? 10_000;
  const deadline = Date.now() + timeoutMs;
  const signal = AbortSignal.timeout(timeoutMs);
  let toolActivity = false;
  try {
    const stopResponse = await runtimeFetch(
      input.target,
      `/v1/runs/${encodeURIComponent(input.runId)}/stop`,
      { method: "POST", signal },
    );
    if (!stopResponse.ok && stopResponse.status !== 404) throw await runtimeError(stopResponse);

    while (Date.now() < deadline) {
      const snapshot = await getRuntimeChatRunStatus({
        runId: input.runId,
        signal,
        target: input.target,
      });
      toolActivity ||= snapshot.toolActivity;
      if (snapshot.status === "cancelled") return { status: "cancelled", toolActivity };
      if (snapshot.status === "completed") return { status: "completed", toolActivity };
      if (snapshot.status === "failed") return { status: "failed", toolActivity };
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  } catch (error) {
    // Hitting this method's own polling deadline means the runtime may still
    // be unwinding. Preserve the stopping barrier; network/auth/status errors
    // before the deadline remain real acknowledgement failures.
    if (Date.now() >= deadline && error instanceof DOMException && (
      error.name === "AbortError" || error.name === "TimeoutError"
    )) {
      return { status: "stopping", toolActivity };
    }
    throw error;
  }
  return { status: "stopping", toolActivity };
}

/** Inject guidance into a live run without stopping it. The runtime queues
 *  the text and appends it to the next tool result at an iteration boundary
 *  (upstream `AIAgent.steer`), so it never cuts an in-flight tool. A 409 means
 *  the run is no longer accepting steer — it finished, is stopping, or has not
 *  started its agent yet — and is reported as `accepted: false`, not thrown. */
export async function steerRuntimeChatRun(input: {
  runId: string;
  signal?: AbortSignal;
  target: HermesRuntimeConfig;
  text: string;
}): Promise<{ accepted: boolean; reason?: "run_not_accepting_steer" }> {
  if (!RUNTIME_RUN_ID.test(input.runId)) {
    throw new HermesRuntimeError("Runtime returned an invalid run id.", 502);
  }
  const text = input.text.trim();
  if (!text) throw new HermesRuntimeError("Steer text is required.", 400);
  const response = await runtimeFetch(
    input.target,
    `/v1/runs/${encodeURIComponent(input.runId)}/steer`,
    {
      body: JSON.stringify({ input: text }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
      signal: input.signal ?? AbortSignal.timeout(10_000),
    },
  );
  if (response.status === 409) return { accepted: false, reason: "run_not_accepting_steer" };
  if (!response.ok) throw await runtimeError(response);
  const body = await response.json().catch(() => null) as { accepted?: unknown } | null;
  return { accepted: body?.accepted === true };
}

// ---------------------------------------------------------------------------
// Multi-agent surfaces (session-chat-v1 patch, upstream v0.21+)
// ---------------------------------------------------------------------------

export type RuntimeGroupsMethod =
  | "list" | "capabilities" | "create" | "state" | "send" | "log"
  | "stop" | "retry" | "approve" | "disband" | "rename";

export class RuntimeGroupsError extends HermesRuntimeError {
  constructor(message: string, status: number, public readonly code: string, public readonly data?: unknown) {
    super(message, status);
    this.name = "RuntimeGroupsError";
  }
}

/** POST /v1/groups/{method} — the hosted-room (group chat) JSON-RPC mirrored
 *  over HTTP by our patch. Params and results are upstream's `groups.*`
 *  envelopes verbatim; a gateway-side error keeps its numeric code. */
export async function callRuntimeGroups(input: {
  method: RuntimeGroupsMethod;
  params?: Record<string, unknown>;
  signal?: AbortSignal;
  target: HermesRuntimeConfig;
}): Promise<Record<string, unknown>> {
  const response = await runtimeFetch(
    input.target,
    `/v1/groups/${encodeURIComponent(input.method)}`,
    {
      body: JSON.stringify(input.params ?? {}),
      headers: { "Content-Type": "application/json" },
      method: "POST",
      signal: input.signal ?? AbortSignal.timeout(60_000),
    },
  );
  const body = await response.json().catch(() => null) as
    | { result?: unknown; error?: { message?: string; code?: string; data?: unknown } }
    | null;
  if (!response.ok) {
    throw new RuntimeGroupsError(
      body?.error?.message || `Runtime groups.${input.method} failed (${response.status})`,
      response.status,
      body?.error?.code || "groups_failed",
      body?.error?.data,
    );
  }
  const result = body?.result;
  return result && typeof result === "object" && !Array.isArray(result) ? result as Record<string, unknown> : {};
}

export type RuntimeSubagentRecord = {
  subagentId: string;
  parentId: string | null;
  depth: number | null;
  goal: string;
  model: string | null;
  startedAt: number | null;
  toolCount: number;
  status: string;
  ownerSessionId: string | null;
};

/** GET /v1/delegation/status — the live delegate_task tree on this runtime. */
export async function getRuntimeDelegationStatus(input: {
  signal?: AbortSignal;
  target: HermesRuntimeConfig;
}): Promise<{ active: RuntimeSubagentRecord[]; paused: boolean }> {
  const response = await runtimeFetch(input.target, "/v1/delegation/status", { signal: input.signal });
  if (!response.ok) throw await runtimeError(response);
  const body = await response.json().catch(() => null) as { active?: unknown; paused?: unknown } | null;
  const rows = Array.isArray(body?.active) ? body.active : [];
  const active: RuntimeSubagentRecord[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const record = row as Record<string, unknown>;
    if (typeof record.subagent_id !== "string") continue;
    active.push({
      subagentId: record.subagent_id,
      parentId: typeof record.parent_id === "string" ? record.parent_id : null,
      depth: typeof record.depth === "number" ? record.depth : null,
      goal: typeof record.goal === "string" ? record.goal : "",
      model: typeof record.model === "string" ? record.model : null,
      startedAt: typeof record.started_at === "number" ? record.started_at : null,
      toolCount: typeof record.tool_count === "number" ? record.tool_count : 0,
      status: typeof record.status === "string" ? record.status : "running",
      ownerSessionId: typeof record.owner_agent_session_id === "string" ? record.owner_agent_session_id : null,
    });
  }
  return { active, paused: body?.paused === true };
}

/** POST /v1/runs/{run_id}/subagents/{subagent_id}/steer — steer one delegated
 *  child of a run this key owns. Same queue-at-next-boundary semantics as
 *  run steering; 403/404/409 are reported as `accepted: false` with the code. */
export async function steerRuntimeSubagent(input: {
  runId: string;
  signal?: AbortSignal;
  subagentId: string;
  target: HermesRuntimeConfig;
  text: string;
}): Promise<{ accepted: boolean; reason?: string }> {
  if (!RUNTIME_RUN_ID.test(input.runId)) {
    throw new HermesRuntimeError("Runtime returned an invalid run id.", 502);
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(input.subagentId)) {
    throw new HermesRuntimeError("Invalid subagent id.", 400);
  }
  const text = input.text.trim();
  if (!text) throw new HermesRuntimeError("Steer text is required.", 400);
  const response = await runtimeFetch(
    input.target,
    `/v1/runs/${encodeURIComponent(input.runId)}/subagents/${encodeURIComponent(input.subagentId)}/steer`,
    {
      body: JSON.stringify({ input: text }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
      signal: input.signal ?? AbortSignal.timeout(10_000),
    },
  );
  if (response.status === 403 || response.status === 404 || response.status === 409) {
    const body = await response.json().catch(() => null) as { error?: { code?: string } } | null;
    return { accepted: false, reason: body?.error?.code || `http_${response.status}` };
  }
  if (!response.ok) throw await runtimeError(response);
  const body = await response.json().catch(() => null) as { accepted?: unknown } | null;
  return { accepted: body?.accepted === true };
}

/** The default profile answers to the runtime key even under a `/p/default`
 *  prefix; only a named profile presents its derived key. */
function runtimeBearer(target: HermesRuntimeConfig): string {
  return target.profile && target.profile !== "default"
    ? profileScopedApiKey(target.apiKey, target.profile)
    : target.apiKey;
}

function runtimePath(target: HermesRuntimeConfig, path: string) {
  return target.profile ? `/p/${encodeURIComponent(target.profile)}${path}` : path;
}

/** The runtime reports session times as Unix epoch *seconds*, as a float
 *  (`1786036468.359`). Stringifying that straight into the UI produced
 *  "Invalid Date", and made the sort below compare digit strings instead of
 *  instants. Normalize everything to ISO here, at the boundary, so no caller
 *  has to know the wire format. ISO also sorts correctly as a string. */
function runtimeTimestamp(value: unknown): string | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    const date = new Date(value * 1000);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    // Older runtime builds sent ISO strings; some send the epoch as a string.
    const epoch = Number(value);
    if (Number.isFinite(epoch) && epoch > 0) {
      const date = new Date(epoch * 1000);
      return Number.isNaN(date.getTime()) ? null : date.toISOString();
    }
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }
  return null;
}

async function runtimeFetch(target: HermesRuntimeConfig, path: string, init: RequestInit = {}) {
  const timeoutSignal = AbortSignal.timeout(target.timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
  return fetch(`${target.baseUrl}${runtimePath(target, path)}`, {
    ...init,
    cache: "no-store",
    signal,
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${runtimeBearer(target)}`,
      ...init.headers,
    },
  });
}

async function runtimeError(response: Response) {
  let body: RuntimeErrorBody | undefined;
  try { body = (await response.json()) as RuntimeErrorBody; } catch {}
  const nested = typeof body?.error === "object" ? body.error.message : body?.error;
  return new HermesRuntimeError(
    nested || body?.detail || `Saad runtime returned ${response.status}.`,
    response.status,
  );
}

const CURRENT_IDENTITY_HASH_LENGTH = 12;
const LEGACY_IDENTITY_HASH_LENGTH = 16;

function identityPrefix(
  identity: DashboardIdentity,
  workspaceMode: RuntimeWorkspaceMode,
  hashLength = CURRENT_IDENTITY_HASH_LENGTH,
) {
  const hash = createHash("sha256")
    .update(`${identity.organizationId}:${identity.userId}`)
    .digest("hex")
    .slice(0, hashLength);
  return `hub_${workspaceMode}_${hash}_`;
}

function legacyRuntimeSessionId(
  identity: DashboardIdentity,
  workspaceMode: RuntimeWorkspaceMode,
  conversationId: string,
) {
  return `${identityPrefix(identity, workspaceMode, LEGACY_IDENTITY_HASH_LENGTH)}${conversationId}`;
}

/* Slack-originated sessions are named by enqueue_personal_slack_event, not by
 * this file, so they carry no identity prefix. The two ids are derivable from
 * each other — session `slack_personal_<hash>` ⇄ conversation `slack_<hash>` —
 * which is what lets a Slack thread be opened from the Hub and continued there.
 *
 * Safe only because these exist solely on a personal runtime, which is
 * per-user. The company runtime is shared by every employee; there the identity
 * prefix is the isolation, and it stays mandatory. Verified 2026-08-06: the
 * company runtime holds zero `slack_personal_*` sessions. */
const SLACK_SESSION_PREFIX = "slack_personal_";
const SLACK_CONVERSATION_PREFIX = "slack_";

export function runtimeSessionId(
  identity: DashboardIdentity,
  workspaceMode: RuntimeWorkspaceMode,
  conversationId: string,
) {
  if (workspaceMode === "personal" && conversationId.startsWith(SLACK_CONVERSATION_PREFIX)) {
    return `${SLACK_SESSION_PREFIX}${conversationId.slice(SLACK_CONVERSATION_PREFIX.length)}`;
  }
  return `${identityPrefix(identity, workspaceMode)}${conversationId}`;
}

export function runtimeSessionTitle(title: string, sessionId: string) {
  // Hermes requires titles to be unique across sessions. Keep the readable
  // prompt while adding a deterministic conversation suffix so two users (or
  // two New Chats) can start with the same sentence without colliding.
  const suffix = ` · ${sessionId.slice(-12)}`;
  const readable = title.trim() || "Conversation";
  return `${readable.slice(0, Math.max(1, 72 - suffix.length)).trimEnd()}${suffix}`;
}

/** Titles carry a ` · <12 chars of session id>` suffix so the runtime's unique
 *  index on titles accepts two conversations that open with the same sentence.
 *  That suffix is for the index, not for the reader — take it back off before
 *  the sidebar shows it. */
function withoutTitleSuffix(title: string, sessionId: string) {
  const suffix = ` · ${sessionId.slice(-12)}`;
  return title.endsWith(suffix) ? title.slice(0, -suffix.length).trimEnd() : title;
}

/** Threads the worker opened before it learned to title them read
 *  "Saad 6dd24b1e" — an id fragment, not a subject, which made a column of
 *  Slack threads indistinguishable. The runtime also returns `preview`, the
 *  opening message, so prefer that for those. New threads get a real title at
 *  creation (`HermesRuntime.session_title` in the runtime worker) and never
 *  reach this branch. */
const PLACEHOLDER_TITLE = /^Saad [0-9a-f]{6,12}$/;

function conversationTitle(session: RuntimeSession, sessionId: string): string {
  const raw = typeof session.title === "string" ? session.title.trim() : "";
  const readable = raw ? withoutTitleSuffix(raw, sessionId) : "";
  const preview = typeof session.preview === "string"
    ? withoutChannelContext(session.preview).replace(/\s+/g, " ").trim()
    : "";
  if (preview && (!readable || PLACEHOLDER_TITLE.test(readable))) return preview.slice(0, 72);
  return readable || "Conversation";
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((part) => {
    if (!part || typeof part !== "object") return [];
    const value = part as { text?: unknown; type?: unknown };
    return value.type === "text" && typeof value.text === "string" ? [value.text] : [];
  }).join("\n");
}

/** A Slack turn reaches the runtime wrapped in the worker's envelopes, and both
 *  are framing for the agent, not for the reader — strip them so the Hub
 *  transcript shows what the person actually said.
 *
 *  Two of them, applied outermost first, because that is the order
 *  `process_job` wraps in (hermes_runtime_worker.py):
 *   - KANBAN_ORIGIN_PREAMBLE, on every Slack turn: a `[dispatch-context]` block
 *     ending at its blank line, carrying the session id a dispatched card must
 *     copy so its result routes back to the thread.
 *   - SHARED_CHANNEL_TURN_PREAMBLE, on channel mentions only: the
 *     de-privileging `[Slack context: …]` line.
 *
 *  Both patterns are anchored, so a message that merely *quotes* one of these
 *  markers mid-text is left alone. */
const DISPATCH_CONTEXT = /^\[dispatch-context\][\s\S]*?\n\n/;
const SLACK_CHANNEL_CONTEXT = /^\[Slack context: [^\]]*\]\s*/;

function withoutChannelContext(text: string): string {
  return text.replace(DISPATCH_CONTEXT, "").replace(SLACK_CHANNEL_CONTEXT, "");
}

export async function getRuntimeHealth(target: HermesRuntimeConfig, signal?: AbortSignal) {
  const response = await runtimeFetch(target, "/health/detailed", { signal });
  if (!response.ok) throw await runtimeError(response);
  return response.json() as Promise<Record<string, unknown>>;
}

export async function listRuntimeConversations(input: {
  identity: DashboardIdentity;
  target: HermesRuntimeConfig;
  workspaceMode: RuntimeWorkspaceMode;
}): Promise<RuntimeConversationSummary[]> {
  const response = await runtimeFetch(input.target, "/api/sessions?limit=200&source=dashboard");
  if (!response.ok) throw await runtimeError(response);
  const body = await response.json() as { data?: RuntimeSession[] };
  const currentPrefix = identityPrefix(input.identity, input.workspaceMode);
  const legacyPrefix = identityPrefix(
    input.identity,
    input.workspaceMode,
    LEGACY_IDENTITY_HASH_LENGTH,
  );
  const conversations = (body.data ?? []).flatMap((session) => {
    const id = typeof session.id === "string" ? session.id : "";
    // A Slack thread is the same Saad and the same memory, so it belongs in this
    // list — the connector card promises exactly that. It is admitted only on a
    // personal runtime; see the note on SLACK_SESSION_PREFIX for why that
    // condition is the whole safety argument.
    const fromSlack = input.workspaceMode === "personal" && id.startsWith(SLACK_SESSION_PREFIX);
    const prefix = fromSlack
      ? SLACK_SESSION_PREFIX
      : id.startsWith(currentPrefix)
        ? currentPrefix
        : id.startsWith(legacyPrefix)
          ? legacyPrefix
          : "";
    if (!prefix) return [];
    const suffix = id.slice(prefix.length);
    const conversationId = fromSlack ? `${SLACK_CONVERSATION_PREFIX}${suffix}` : suffix;
    if (!suffix || !/^[a-zA-Z0-9_-]{1,80}$/.test(conversationId)) return [];
    // Deploy smoke-test probes (hub-smoke-*) are not user conversations and
    // must never surface in the Hub chat list.
    if (isSmokeConversationId(conversationId)) return [];
    const rawCount = Number(session.message_count ?? 0);
    // Origin is encoded in the conversation-id prefix; Slack is detected above
    // by its session prefix. The prefix registry lives in conversation-origin.ts
    // (kept server-only-free so node --test can exercise it).
    const origin = fromSlack
      ? { source: "slack" as ConversationSource }
      : describeConversationId(conversationId);
    return [{
      conversationId,
      messageCount: Number.isFinite(rawCount) ? Math.ceil(Math.max(0, rawCount) / 2) : 0,
      source: origin.source,
      ...(origin.sourceAgentId ? { sourceAgentId: origin.sourceAgentId } : {}),
      title: conversationTitle(session, id),
      updatedAt: runtimeTimestamp(session.last_active)
        ?? runtimeTimestamp(session.started_at)
        ?? new Date(0).toISOString(),
      workspaceMode: input.workspaceMode,
    }];
  }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  // A conversation can temporarily have both an old (65/66-character) and a
  // compact session while users transition. Show one sidebar entry, preferring
  // whichever copy was active most recently.
  const unique = new Map<string, RuntimeConversationSummary>();
  for (const conversation of conversations) {
    if (!unique.has(conversation.conversationId)) {
      unique.set(conversation.conversationId, conversation);
    }
  }
  return [...unique.values()];
}

export async function getRuntimeConversationMessages(input: {
  conversationId: string;
  identity: DashboardIdentity;
  target: HermesRuntimeConfig;
  workspaceMode: RuntimeWorkspaceMode;
}): Promise<RuntimeConversationMessage[]> {
  const sessionId = runtimeSessionId(input.identity, input.workspaceMode, input.conversationId);
  const response = await runtimeFetch(
    input.target,
    `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
  );
  let resolvedSessionId = sessionId;
  let resolvedResponse = response;
  if (response.status === 404) {
    const legacySessionId = legacyRuntimeSessionId(
      input.identity,
      input.workspaceMode,
      input.conversationId,
    );
    resolvedSessionId = legacySessionId;
    resolvedResponse = await runtimeFetch(
      input.target,
      `/api/sessions/${encodeURIComponent(legacySessionId)}/messages`,
    );
  }
  if (resolvedResponse.status === 404) {
    throw new HermesRuntimeError("This conversation was not found.", 404);
  }
  if (!resolvedResponse.ok) throw await runtimeError(resolvedResponse);
  const body = await resolvedResponse.json() as { data?: RuntimeMessage[] };
  const approvalParts = approvalPartsByMessage(body.data ?? []);
  return (body.data ?? []).flatMap((message, index) => {
    if (message.role !== "user" && message.role !== "assistant") return [];
    // Tool-call turns and tool results carry no text. They are part of the
    // session, not of the transcript a person reads — kept in, each one renders
    // as a bare avatar row with nothing under it.
    const rawContent = withoutChannelContext(messageText(message.content));
    const content = message.role === "assistant"
      ? stripGoalTerminalStatus(rawContent)
      : rawContent;
    const uiParts = approvalParts.get(index);
    if (content.trim().length === 0 && !uiParts?.length) return [];
    return [{
      content,
      id: typeof message.id === "string"
        ? message.id
        : typeof message.id === "number" && Number.isSafeInteger(message.id)
          ? String(message.id)
          : `${resolvedSessionId}-${index}`,
      role: message.role,
      ...(uiParts?.length ? { uiParts } : {}),
    }];
  });
}

/** Hard-deletes the conversation from the runtime's own state.db.
 *
 *  The runtime treats DELETE as idempotent — an id that is already gone returns
 *  `{ok: true, already_absent: true}` rather than 404 — so this resolves
 *  cleanly on a double click. Both the current and legacy session-id shapes are
 *  removed, because a conversation can briefly exist under both while a user
 *  transitions (the same reason listRuntimeConversations de-duplicates). */
export async function deleteRuntimeConversation(input: {
  conversationId: string;
  identity: DashboardIdentity;
  target: HermesRuntimeConfig;
  workspaceMode: RuntimeWorkspaceMode;
}): Promise<void> {
  const sessionIds = [
    runtimeSessionId(input.identity, input.workspaceMode, input.conversationId),
    legacyRuntimeSessionId(input.identity, input.workspaceMode, input.conversationId),
  ];
  for (const sessionId of sessionIds) {
    const response = await runtimeFetch(
      input.target,
      `/api/sessions/${encodeURIComponent(sessionId)}`,
      { method: "DELETE" },
    );
    // 404 means the id never existed under this shape, which is expected for
    // whichever of the two shapes this conversation does not use.
    if (!response.ok && response.status !== 404) throw await runtimeError(response);
  }
}

export async function streamRuntimeChat(input: {
  /** Ephemeral per-turn system instructions. The runtime must not persist this
   * as the user's message or mutate the selected profile. */
  instructions?: string;
  message: RuntimeChatMessage;
  sessionId: string;
  sessionKey: string;
  target: HermesRuntimeConfig;
  title: string;
  /** Per-conversation model override (the chat header switcher). Sent on every
   *  turn and also applied at session creation / re-synced before each turn,
   *  because the runtime treats a session-persisted model as the standing
   *  selection and it wins over per-request body values. */
  model?: string;
  /** Provider slug for personal BYOK models; company models omit it. */
  provider?: string;
  signal?: AbortSignal;
}) {
  const createResponse = await runtimeFetch(input.target, "/api/sessions", {
    method: "POST",
    body: JSON.stringify({
      id: input.sessionId,
      source: "dashboard",
      title: runtimeSessionTitle(input.title, input.sessionId),
      ...(input.model
        ? { model: input.model, ...(input.provider ? { provider: input.provider } : {}) }
        : {}),
    }),
    headers: { "Content-Type": "application/json" },
    signal: input.signal,
  });
  if (!createResponse.ok && createResponse.status !== 409) throw await runtimeError(createResponse);
  if (createResponse.status === 409) {
    // A 409 can mean either "this id already exists" (safe follow-up) or
    // "another session owns this title" (unsafe to continue). Verify the
    // requested session itself exists before streaming into it.
    const existing = await runtimeFetch(
      input.target,
      `/api/sessions/${encodeURIComponent(input.sessionId)}/messages`,
      { signal: input.signal },
    );
    if (!existing.ok) throw await runtimeError(createResponse);
  }

  // The runtime's session model is a standing selection: once POST /api/sessions
  // stamps a model on the row (config default when none is given), later
  // per-request model values are ignored. Re-sync the current header pick
  // through the session model endpoint before streaming so a mid-conversation
  // switch (or a reload with a stored pick) actually takes effect.
  //
  // The lock endpoint is a Browser-model-lock contract and refuses models it
  // cannot route as an explicit alias — in particular it treats a model equal
  // to the runtime's own default as a "silent global fallback" and 409s.
  // Company-paid picks (openai-codex/*, no provider) are already stamped on
  // session creation and honored per request, so they skip the lock sync;
  // only BYO provider picks need the standing lock.
  if (input.model && input.provider) {
    const syncResponse = await runtimeFetch(
      input.target,
      `/api/sessions/${encodeURIComponent(input.sessionId)}/model`,
      {
        method: "POST",
        body: JSON.stringify({
          model: input.model,
          ...(input.provider ? { provider: input.provider } : {}),
        }),
        headers: { "Content-Type": "application/json" },
        signal: input.signal,
      },
    );
    if (!syncResponse.ok) throw await runtimeError(syncResponse);
  }

  const response = await runtimeFetch(
    input.target,
    `/api/sessions/${encodeURIComponent(input.sessionId)}/chat/stream`,
    {
      method: "POST",
      body: JSON.stringify({
        ...(input.instructions ? { instructions: input.instructions } : {}),
        message: input.message,
        ...(input.model
          ? { model: input.model, ...(input.provider ? { provider: input.provider } : {}) }
          : {}),
      }),
      headers: {
        Accept: "text/event-stream",
        "Content-Type": "application/json",
        "X-Hermes-Session-Key": input.sessionKey,
      },
      signal: input.signal,
    },
  );
  if (!response.ok) throw await runtimeError(response);
  if (!response.body) throw new HermesRuntimeError("Saad returned an empty stream.", 502);
  return response;
}
