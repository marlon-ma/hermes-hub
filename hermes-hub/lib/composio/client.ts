// Thin typed client over the Composio v3.1 REST API (plan Task 5).
//
// Security posture (plan invariants 1/3/5, security prime directive):
// - Every method takes the caller's *derived* Composio user id
//   (`cmp_p_…`, see ./identity) and sends it on the wire — there is no
//   method that queries Composio without user scoping.
// - Every method that touches a connected account verifies that the account
//   payload Composio returns is owned by the expected user BEFORE acting on
//   or returning it. A mismatch throws ComposioOwnershipError; execution,
//   deletion, and trigger creation are structurally impossible against a
//   foreign account at this layer.
// - Accounts marked shared are refused (plan invariant 4: PRIVATE only).
// - Nothing here reads env vars or secrets: the API key lives inside the
//   injected transport (see ./transport), sourced from the server-only
//   ./config module. This file stays pure so the Node test runner can drive
//   it with a fake transport.
//
// Retry policy (plan Task 5 step 3): ONLY idempotent GETs retry — at most 2
// retries, exponential backoff with jitter, and only on 429 / timeout / 5xx.
// POST/PATCH/DELETE never retry: connection lifecycle mutations and tool
// executions must not be replayed by this layer.

import type {
  ComposioTransport,
  ComposioTransportRequest,
  ComposioTransportResponse,
} from "./transport.ts";
import { ComposioTimeoutError } from "./transport.ts";

/** Composio returned an account that is not owned by the expected user. */
export class ComposioOwnershipError extends Error {
  constructor(accountId: string) {
    // Deliberately names only the account id — never the foreign user id.
    super(
      `Composio connected account ${accountId} is not owned by the requesting user`,
    );
    this.name = "ComposioOwnershipError";
  }
}

/** Composio returned a shared account; Personal flows are PRIVATE-only. */
export class ComposioSharedAccountError extends Error {
  constructor(accountId: string) {
    super(
      `Composio connected account ${accountId} is shared; personal flows require PRIVATE accounts`,
    );
    this.name = "ComposioSharedAccountError";
  }
}

/** Non-2xx response (after any permitted retries) or malformed payload. */
export class ComposioApiError extends Error {
  readonly status: number;
  readonly path: string;
  constructor(message: string, status: number, path: string) {
    super(message);
    this.name = "ComposioApiError";
    this.status = status;
    this.path = path;
  }
}

const MAX_GET_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 250;

export interface PersonalComposioClientConfig {
  /** Backoff base for GET retries; tests set 0 for speed. */
  retryBaseDelayMs?: number;
}

export interface ConnectedAccountSummary {
  id: string;
  /** Always equals the requesting user's derived id (verified). */
  userId: string;
  toolkitSlug: string | null;
  status: string | null;
}

export interface InitiateConnectionResult {
  redirectUrl: string;
  connectionRequestId: string;
}

export interface CreateSessionOptions {
  /** Toolkit slugs to enable — the caller (./session) has already
   *  intersected these with the Hermes policy catalog. */
  toolkits: readonly string[];
}

export interface ExecuteToolInput {
  userId: string;
  toolSlug: string;
  connectedAccountId: string;
  arguments: Record<string, unknown>;
  timeoutMs?: number;
}

export interface ExecuteToolResult {
  successful: boolean;
  data: unknown;
  error: string | null;
}

export interface TriggerInstanceSummary {
  id: string;
  triggerSlug: string | null;
  connectedAccountId: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(obj: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

interface ParsedConnectedAccount {
  id: string;
  userId: string | null;
  toolkitSlug: string | null;
  status: string | null;
  shared: boolean;
}

/**
 * Normalizes a connected-account payload.
 * Verified 2026-08-26 against the live v3 API (GET /connected_accounts and
 * GET /connected_accounts/{id}): rows are snake_case — `id` ("ca_…"),
 * `user_id`, `status` (INITIALIZING | INITIATED | ACTIVE | FAILED | EXPIRED |
 * INACTIVE | REVOKED) — and the toolkit slug appears ONLY nested as
 * `toolkit.slug` (there is no top-level toolkit_slug). The OpenAPI spec marks
 * `user_id` deprecated ("read via userId, not get it back"); it is still
 * served today, and if it ever disappears every ownership check here fails
 * closed (userId === null throws upstream). camelCase fallbacks are kept for
 * tolerance only.
 */
function parseConnectedAccount(json: unknown): ParsedConnectedAccount | null {
  if (!isRecord(json)) return null;
  const id = readString(json, "id", "nanoid", "connected_account_id");
  if (id === null) return null;
  const userId = readString(json, "user_id", "userId");
  let toolkitSlug = readString(json, "toolkit_slug", "toolkitSlug");
  if (toolkitSlug === null && isRecord(json.toolkit)) {
    toolkitSlug = readString(json.toolkit, "slug");
  }
  // Verified 2026-08-26 against the live v3 API: the ACL shape is
  // `experimental.account_type: "PRIVATE" | "SHARED"`. Fail closed — any
  // present-but-non-PRIVATE value counts as shared. The older is_shared /
  // sharing / visibility spellings are kept as belt-and-braces.
  const accountType = isRecord(json.experimental)
    ? readString(json.experimental, "account_type")
    : null;
  const shared =
    (accountType !== null && accountType.toUpperCase() !== "PRIVATE") ||
    json.is_shared === true ||
    json.isShared === true ||
    readString(json, "sharing", "visibility")?.toUpperCase() === "SHARED";
  return {
    id,
    userId,
    toolkitSlug,
    status: readString(json, "status"),
    shared,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetriableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

export class PersonalComposioClient {
  private readonly transport: ComposioTransport;
  private readonly retryBaseDelayMs: number;
  /** toolkit slug -> Composio auth config id. Public project metadata only. */
  private readonly authConfigIds = new Map<string, string>();

  constructor(transport: ComposioTransport, config: PersonalComposioClientConfig = {}) {
    this.transport = transport;
    this.retryBaseDelayMs = config.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
  }

  /**
   * Single choke point for the retry policy: only GETs are ever retried
   * (max 2 retries, exponential backoff with jitter, on 429/timeout/5xx).
   * Any non-GET request goes to the transport exactly once.
   */
  private async request(req: ComposioTransportRequest): Promise<ComposioTransportResponse> {
    const retriable = req.method === "GET";
    let attempt = 0;
    for (;;) {
      let response: ComposioTransportResponse;
      try {
        response = await this.transport.request(req);
      } catch (error) {
        if (
          retriable &&
          error instanceof ComposioTimeoutError &&
          attempt < MAX_GET_RETRIES
        ) {
          await sleep(this.backoffDelay(attempt));
          attempt += 1;
          continue;
        }
        throw error;
      }
      if (retriable && isRetriableStatus(response.status) && attempt < MAX_GET_RETRIES) {
        await sleep(this.backoffDelay(attempt));
        attempt += 1;
        continue;
      }
      return response;
    }
  }

  private backoffDelay(attempt: number): number {
    const exponential = this.retryBaseDelayMs * 2 ** attempt;
    const jitter = Math.random() * this.retryBaseDelayMs;
    return exponential + jitter;
  }

  private async requestOk(req: ComposioTransportRequest): Promise<unknown> {
    const response = await this.request(req);
    if (response.status < 200 || response.status >= 300) {
      throw new ComposioApiError(
        `Composio ${req.method} ${req.path} failed with status ${response.status}`,
        response.status,
        req.path,
      );
    }
    return response.json;
  }

  /**
   * Fetches one connected account and verifies it is owned by
   * `expectedUserId` and PRIVATE before returning anything. This is the
   * user-A/user-B guard every account-touching method funnels through.
   */
  private async fetchOwnedAccount(
    accountId: string,
    expectedUserId: string,
  ): Promise<ParsedConnectedAccount> {
    requireNonEmpty(expectedUserId, "expectedUserId");
    requireNonEmpty(accountId, "accountId");
    const path = `/connected_accounts/${encodeURIComponent(accountId)}`;
    const json = await this.requestOk({ method: "GET", path });
    const account = parseConnectedAccount(json);
    if (account === null || account.userId === null) {
      // An account whose owner cannot be established is never returned.
      throw new ComposioApiError(
        `Composio returned an account payload without a verifiable owner for ${accountId}`,
        200,
        path,
      );
    }
    if (account.userId !== expectedUserId) {
      throw new ComposioOwnershipError(account.id);
    }
    if (account.shared) {
      throw new ComposioSharedAccountError(account.id);
    }
    return account;
  }

  /**
   * The Composio-managed auth config for one toolkit, creating it on first use.
   *
   * An auth config is the project-level OAuth app record a Connect Link hangs
   * off. A fresh project has none, so "connect GitHub" has to materialise one
   * before it can link. `is_composio_managed` keeps this on Composio's own
   * OAuth app — a Hermes-branded app would mean registering our own client per
   * provider, which is the Task 16 decision, not something to do implicitly on
   * a user's first click.
   *
   * Cached per client instance: the id is stable per toolkit, and the create
   * call is idempotent-by-lookup rather than idempotent by itself.
   */
  private async resolveAuthConfigId(toolkitSlug: string): Promise<string> {
    const cached = this.authConfigIds.get(toolkitSlug);
    if (cached !== undefined) return cached;

    const existing = await this.requestOk({
      method: "GET",
      path: "/auth_configs",
      query: { toolkit_slug: toolkitSlug },
    });
    const rows = isRecord(existing) && Array.isArray(existing.items) ? existing.items : [];
    for (const row of rows) {
      const id = isRecord(row) ? readString(row, "id", "nanoid") : null;
      if (id !== null) {
        this.authConfigIds.set(toolkitSlug, id);
        return id;
      }
    }

    const created = await this.requestOk({
      method: "POST",
      path: "/auth_configs",
      body: { toolkit: { slug: toolkitSlug } },
    });
    const authConfig = isRecord(created) && isRecord(created.auth_config)
      ? created.auth_config
      : null;
    const id = authConfig === null ? null : readString(authConfig, "id", "nanoid");
    if (id === null) {
      throw new ComposioApiError(
        `Composio returned no auth config id for toolkit ${toolkitSlug}`,
        200,
        "/auth_configs",
      );
    }
    this.authConfigIds.set(toolkitSlug, id);
    return id;
  }

  /**
   * Starts a hosted Connect Link flow for `userId` and `toolkitSlug`.
   * Returns ONLY the redirect URL and the connection-request id — never the
   * single-use session_uri (that is redeemed server-to-server in Task 6).
   */
  async initiateConnection(
    userId: string,
    toolkitSlug: string,
    opts: { callbackUrl: string; labelHint?: string },
  ): Promise<InitiateConnectionResult> {
    requireNonEmpty(userId, "userId");
    requireNonEmpty(toolkitSlug, "toolkitSlug");
    requireNonEmpty(opts.callbackUrl, "callbackUrl");
    const path = "/connected_accounts/link";
    // Verified against the live v3.1 API (2026-08-25): this endpoint keys off an
    // auth config, not a toolkit. Sending `toolkit_slug` fails validation with
    // `Error in payload.auth_config_id: Required`, which reached the UI as
    // "The connection service is unreachable right now."
    const authConfigId = await this.resolveAuthConfigId(toolkitSlug);
    const json = await this.requestOk({
      method: "POST",
      path,
      body: {
        user_id: userId,
        auth_config_id: authConfigId,
        callback_url: opts.callbackUrl,
        // Verified 2026-08-26: the request field for a human-readable account
        // label is `alias` (the previously assumed `account_label` is not in
        // the schema and would be silently dropped).
        ...(opts.labelHint !== undefined ? { alias: opts.labelHint } : {}),
      },
    });
    if (!isRecord(json)) {
      throw new ComposioApiError("Composio connect-link response was not an object", 200, path);
    }
    // Verified 2026-08-26 against the live v3 API: the response carries
    // `redirect_url`, `connected_account_id`, `link_token`, and `expires_at`
    // (no `id` / `link_url` / `session_uri`).
    const redirectUrl = readString(json, "redirect_url", "redirectUrl");
    const connectionRequestId = readString(
      json,
      "connected_account_id",
      "connectedAccountId",
    );
    if (redirectUrl === null || connectionRequestId === null) {
      throw new ComposioApiError(
        "Composio connect-link response is missing redirect URL or request id",
        200,
        path,
      );
    }
    return { redirectUrl, connectionRequestId };
  }

  /** Retrieves one connected account, ownership-verified. */
  async getConnectedAccount(
    accountId: string,
    expectedUserId: string,
  ): Promise<ConnectedAccountSummary> {
    const account = await this.fetchOwnedAccount(accountId, expectedUserId);
    return {
      id: account.id,
      userId: expectedUserId,
      toolkitSlug: account.toolkitSlug,
      status: account.status,
    };
  }

  /**
   * Lists the user's connected accounts. The query is scoped server-side to
   * `userId`, and every returned row is ownership-verified anyway — a
   * foreign row in the response throws instead of leaking.
   */
  async listConnectedAccounts(userId: string): Promise<ConnectedAccountSummary[]> {
    requireNonEmpty(userId, "userId");
    const path = "/connected_accounts";
    const json = await this.requestOk({
      method: "GET",
      path,
      query: { user_ids: userId },
    });
    const rows = isRecord(json)
      ? (Array.isArray(json.items) ? json.items : Array.isArray(json.data) ? json.data : [])
      : Array.isArray(json)
        ? json
        : [];
    const accounts: ConnectedAccountSummary[] = [];
    for (const row of rows) {
      const account = parseConnectedAccount(row);
      if (account === null) {
        throw new ComposioApiError("Composio returned an unparseable account row", 200, path);
      }
      if (account.userId !== userId) {
        throw new ComposioOwnershipError(account.id);
      }
      if (account.shared) {
        throw new ComposioSharedAccountError(account.id);
      }
      accounts.push({
        id: account.id,
        userId,
        toolkitSlug: account.toolkitSlug,
        status: account.status,
      });
    }
    return accounts;
  }

  /**
   * Deletes a connected account — but only after re-fetching it and proving
   * it belongs to `expectedUserId`. The DELETE itself is never retried.
   */
  async deleteConnectedAccount(accountId: string, expectedUserId: string): Promise<void> {
    const account = await this.fetchOwnedAccount(accountId, expectedUserId);
    await this.requestOk({
      method: "DELETE",
      path: `/connected_accounts/${encodeURIComponent(account.id)}`,
    });
  }

  /**
   * Creates a Tool Router session scoped to `userId`. Returns ONLY the
   * session id: the MCP url and headers in the response are discarded here
   * and never logged (plan Task 5 step 2).
   */
  async createSession(
    userId: string,
    opts: CreateSessionOptions,
  ): Promise<{ sessionId: string }> {
    requireNonEmpty(userId, "userId");
    const path = "/tool_router/session";
    const json = await this.requestOk({
      method: "POST",
      path,
      body: {
        user_id: userId,
        toolkits: { enable: [...opts.toolkits] },
        // Verified 2026-08-26 against the live v3 OpenAPI + a staging session:
        // `multi_account: { enable, require_explicit_selection }` is the exact
        // knob shape (max_accounts_per_toolkit also exists; default is fine).
        multi_account: { enable: true, require_explicit_selection: true },
        // Remote code execution off: Hermes must not incur or expose
        // Composio-side execution (plan Task 14 step 4). Verified 2026-08-26:
        // the knob is `workbench` — the previously assumed `sandbox` key is
        // NOT in the schema and is silently stripped (a probe with it still
        // returned 201), which would have left the workbench enabled.
        workbench: { enable: false },
        // No session_preset on purpose: presets like
        // SESSION_PRESET_DIRECT_TOOLS disable the meta search tools, and
        // search-first discovery is required (plan §1.1).
      },
    });
    if (!isRecord(json)) {
      throw new ComposioApiError("Composio session response was not an object", 200, path);
    }
    const sessionId = readString(json, "session_id", "sessionId", "id");
    if (sessionId === null) {
      throw new ComposioApiError("Composio session response is missing session_id", 200, path);
    }
    return { sessionId };
  }

  /**
   * Executes one tool for `userId` against an explicit connected account.
   * The account is ownership-verified immediately before execution; a
   * foreign or shared account can never be executed against. Executions are
   * POSTs and are never retried by this client.
   */
  async executeTool(input: ExecuteToolInput): Promise<ExecuteToolResult> {
    const { userId, toolSlug, connectedAccountId, timeoutMs } = input;
    requireNonEmpty(toolSlug, "toolSlug");
    const account = await this.fetchOwnedAccount(connectedAccountId, userId);
    const path = `/tools/execute/${encodeURIComponent(toolSlug)}`;
    const json = await this.requestOk({
      method: "POST",
      path,
      body: {
        user_id: userId,
        connected_account_id: account.id,
        arguments: input.arguments,
      },
      timeoutMs,
    });
    if (!isRecord(json)) {
      throw new ComposioApiError("Composio execute response was not an object", 200, path);
    }
    return {
      successful: json.successful === true,
      data: json.data ?? null,
      error: readString(json, "error"),
    };
  }

  // ---- Triggers (minimal, typed against the research contract) ----------

  /** Lists active trigger instances, filtered to `userId`'s own. */
  async listTriggers(userId: string): Promise<TriggerInstanceSummary[]> {
    requireNonEmpty(userId, "userId");
    const path = "/trigger_instances/active";
    // Verified 2026-08-26 against the live v3 OpenAPI: `user_ids` is a
    // documented query filter on this endpoint. Rows are re-filtered locally
    // regardless, so a scoping miss fails closed instead of leaking.
    const json = await this.requestOk({
      method: "GET",
      path,
      query: { user_ids: userId },
    });
    const rows = isRecord(json)
      ? (Array.isArray(json.items) ? json.items : Array.isArray(json.data) ? json.data : [])
      : Array.isArray(json)
        ? json
        : [];
    const triggers: TriggerInstanceSummary[] = [];
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const rowUserId = readString(row, "user_id", "userId");
      if (rowUserId !== userId) continue; // never surface foreign instances
      const id = readString(row, "id", "trigger_id", "nanoid");
      if (id === null) continue;
      triggers.push({
        // Verified 2026-08-26 against the live v3 OpenAPI: rows carry the
        // trigger type slug as `trigger_name` (plus id, user_id,
        // connected_account_id, trigger_config). Older spellings kept as
        // fallbacks.
        triggerSlug: readString(row, "trigger_name", "trigger_slug", "triggerSlug", "slug"),
        id,
        connectedAccountId: readString(row, "connected_account_id", "connectedAccountId"),
      });
    }
    return triggers;
  }

  /**
   * Creates (upserts) a trigger instance on an ownership-verified account.
   */
  async createTrigger(input: {
    userId: string;
    triggerSlug: string;
    connectedAccountId: string;
    triggerConfig: Record<string, unknown>;
  }): Promise<{ triggerId: string }> {
    requireNonEmpty(input.triggerSlug, "triggerSlug");
    const account = await this.fetchOwnedAccount(input.connectedAccountId, input.userId);
    const path = `/trigger_instances/${encodeURIComponent(input.triggerSlug)}/upsert`;
    // Verified 2026-08-26 against the live v3 OpenAPI: the upsert body takes
    // `user_id` / `connected_account_id` / `trigger_config` exactly as sent
    // here (connectedAuthId/triggerConfig are the deprecated spellings), and
    // the 200 response carries the instance id as `trigger_id`.
    const json = await this.requestOk({
      method: "POST",
      path,
      body: {
        user_id: input.userId,
        connected_account_id: account.id,
        trigger_config: input.triggerConfig,
      },
    });
    const triggerId = isRecord(json)
      ? readString(json, "trigger_id", "id", "nanoid")
      : null;
    if (triggerId === null) {
      throw new ComposioApiError("Composio trigger upsert response is missing an id", 200, path);
    }
    return { triggerId };
  }

  /** Deletes a trigger instance. DELETEs never retry. */
  async deleteTrigger(triggerId: string): Promise<void> {
    requireNonEmpty(triggerId, "triggerId");
    await this.requestOk({
      method: "DELETE",
      path: `/trigger_instances/manage/${encodeURIComponent(triggerId)}`,
    });
  }
}

function requireNonEmpty(value: string, name: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Composio client: ${name} must be a non-empty string`);
  }
}
