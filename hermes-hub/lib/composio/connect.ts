// Callback-verified Connect Links for the personal Composio platform (plan
// Task 6, review doc §3b Amendment 2).
//
// Everything testable lives here; the four app/api/personal/composio routes
// are thin wrappers that build `ConnectHandlerDeps` from server-only modules
// (requireDashboardIdentity, getPersonalComposioConfig, the admin Supabase
// client, the real transport) and translate the returned result objects into
// NextResponse. This module itself is pure by injection: it reads no
// environment, imports nothing server-only, and the Node test runner drives
// it with fake api/client/store objects.
//
// Security posture (SECURITY PRIME DIRECTIVE):
// - The browser never supplies user/runtime/account scoping. Account ids in
//   the URL are resolved to a `personal_composio_accounts` row owned by the
//   authenticated identity FIRST; only that row's `connected_account_id` is
//   ever forwarded to Composio. A non-owned or unknown id is a 404 (never a
//   403 — existence is not leaked) and produces zero Composio calls.
// - The connect state cookie is AES-256-GCM ciphertext bound to the user who
//   started the flow. The callback requires the authenticated identity to
//   equal the cookie's user (anti session-fixation), clears the cookie
//   (single use), and verifies the completed account's ownership BOTH
//   locally (complete_auth payload) and through the ownership-verifying
//   client layer before anything is persisted.
// - The single-use Composio `session_uri` exists only inside the encrypted
//   cookie; it is never persisted, logged, or returned in a JSON body.
//
// API-surface note (verified 2026-08-26 against the live v3 API): the Link
// flow issues no session_uri and needs no complete_auth redemption — the
// callback finalizes by re-fetching the pre-allocated connected account.
// `createComposioConnectApi` therefore speaks /connected_accounts/link, the
// account GET, and the status PATCH (the endpoints the client layer does not
// expose) over the SAME injected transport, following the client's parsing
// conventions. Ownership verification still funnels through the client layer
// (`getConnectedAccount` / `deleteConnectedAccount`); v3 has no separate
// revoke endpoint, so account deletion is the revocation surface.

import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from "node:crypto";

import type { SupabaseClient } from "@supabase/supabase-js";

import { createComposioToolkitMetadataSource } from "./catalog.ts";
import {
  ComposioApiError,
  ComposioOwnershipError,
  ComposioSharedAccountError,
} from "./client.ts";
import type { PersonalComposioClient } from "./client.ts";
import type { PersonalComposioConfig } from "./config-core.ts";
import { derivePersonalComposioUserId } from "./identity.ts";
import { IDENTITY_TOOLS, probeProviderHint } from "./identity-probe.ts";
import type { ToolPolicyEntry } from "./policy.ts";
import { blockedToolkitSlugs } from "./session.ts";
import { ComposioTimeoutError } from "./transport.ts";
import type { ComposioTransport } from "./transport.ts";

// ---- Constants shared with the route wrappers ---------------------------

export const CONNECT_COOKIE_NAME = "composio_connect";
/** The cookie is scoped to the callback route only. */
export const CONNECT_COOKIE_PATH = "/api/personal/composio/callback";
/** 10-minute ceiling on a pending Connect Link (plan Task 6). */
export const CONNECT_STATE_TTL_SECONDS = 600;
export const CONNECT_CALLBACK_ROUTE = "/api/personal/composio/callback";

export const CONNECT_SUCCESS_REDIRECT = "/connections?connectionSuccess=composio";
export const CONNECT_ERROR_REDIRECT = "/connections?connectionError=composio_state";
/** Non-state failures (Composio unreachable, completion refused, ...). */
export const CONNECT_FAILURE_REDIRECT = "/connections?connectionError=composio_callback";

const MAX_LABEL_LENGTH = 64;
const TOOLKIT_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,79}$/;
const UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Route-mappable failure: `status` becomes the HTTP status. */
export class ConnectFlowError extends Error {
  readonly status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.name = "ConnectFlowError";
    this.status = status;
  }
}

// ---- Encrypted connect-state cookie -------------------------------------
// Same construction as ./session.ts session-id encryption (AES-256-GCM under
// an HKDF-SHA256 key derived from the server-held id salt), with its own
// HKDF context so state cookies and session rows can never decrypt each
// other's ciphertext.

const STATE_VERSION = "v1";
const STATE_HKDF_SALT = "hermes-composio-connect-state";
const STATE_HKDF_INFO = "hermes-composio-connect-state-encryption:v1";
const IV_BYTES = 12;
const KEY_BYTES = 32;
const MIN_SALT_LENGTH = 32;

export interface ConnectState {
  v: 1;
  /** Hermes auth user id (uuid) that STARTED the flow — the callback must be
   *  authenticated as exactly this user. */
  userId: string;
  /** The user's Personal Runtime, resolved server-side at initiation. */
  runtimeId: string;
  toolkit: string;
  /** The connected account the link flow allocated; lives only in this
   *  ciphertext so the callback cannot be aimed at another account. */
  connectedAccountId: string;
  nonce: string;
  /** Issued-at / expiry, unix seconds. */
  iat: number;
  exp: number;
  /** Optional user-chosen account label carried through to the upsert. */
  label?: string;
}

function deriveStateKey(idSalt: string): Buffer {
  if (typeof idSalt !== "string" || idSalt.length < MIN_SALT_LENGTH) {
    throw new Error(
      `Composio connect-state encryption requires an id salt of at least ${MIN_SALT_LENGTH} characters`,
    );
  }
  return Buffer.from(
    hkdfSync("sha256", idSalt, STATE_HKDF_SALT, STATE_HKDF_INFO, KEY_BYTES),
  );
}

/** Encrypts the connect state for the `composio_connect` cookie. */
export function encryptConnectState(idSalt: string, state: ConnectState): string {
  const key = deriveStateKey(idSalt);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plaintext = JSON.stringify(state);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    STATE_VERSION,
    iv.toString("base64url"),
    ciphertext.toString("base64url"),
    tag.toString("base64url"),
  ].join(".");
}

/**
 * Decrypts and validates a connect-state cookie. Throws ConnectFlowError on
 * ANY malformed, tampered, wrong-key, structurally invalid, or expired value
 * — uniformly, so a forged cookie is indistinguishable from a stale one.
 */
export function decryptConnectState(
  idSalt: string,
  stored: string,
  nowMs: number = Date.now(),
): ConnectState {
  const invalid = () =>
    new ConnectFlowError("The connection request is no longer valid.", 400);
  const key = deriveStateKey(idSalt);
  const parts = typeof stored === "string" ? stored.split(".") : [];
  if (parts.length !== 4 || parts[0] !== STATE_VERSION) throw invalid();
  const [, ivPart, ciphertextPart, tagPart] = parts;
  const iv = Buffer.from(ivPart, "base64url");
  const ciphertext = Buffer.from(ciphertextPart, "base64url");
  const tag = Buffer.from(tagPart, "base64url");
  if (iv.length !== IV_BYTES || tag.length !== 16) throw invalid();
  let plaintext: string;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw invalid();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    throw invalid();
  }
  if (!isRecord(parsed)) throw invalid();
  const state = parsed as Partial<ConnectState>;
  if (
    state.v !== 1 ||
    typeof state.userId !== "string" ||
    typeof state.runtimeId !== "string" ||
    typeof state.toolkit !== "string" ||
    typeof state.connectedAccountId !== "string" ||
    typeof state.nonce !== "string" ||
    typeof state.iat !== "number" ||
    typeof state.exp !== "number" ||
    (state.label !== undefined && typeof state.label !== "string")
  ) {
    throw invalid();
  }
  // Expiry is enforced server-side regardless of the cookie's Max-Age; the
  // TTL ceiling also caps a forged-far-future exp.
  const nowSeconds = Math.floor(nowMs / 1000);
  if (state.exp <= nowSeconds || state.exp - state.iat > CONNECT_STATE_TTL_SECONDS) {
    throw invalid();
  }
  return state as ConnectState;
}

// ---- Provider hint masking ----------------------------------------------

/**
 * Masks a provider account hint for persistence. Emails become
 * `<first char>•••@<domain>` — the full local part is never stored (the
 * migration's provider_account_hint contract). Non-email hints pass through
 * truncated to the column limit.
 */
export function maskProviderHint(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (value.length === 0) return null;
  const at = value.indexOf("@");
  if (at >= 0) {
    const domain = value.slice(at + 1).trim();
    if (domain.length === 0) return null;
    const first = value.charAt(0) === "@" ? "•" : value.charAt(0);
    return `${first}•••@${domain}`.slice(0, 120);
  }
  return value.slice(0, 120);
}

// ---- Connect-link API over the injected transport -----------------------

export interface CompletedConnectedAccount {
  id: string;
  userId: string | null;
  toolkitSlug: string | null;
  status: string | null;
  shared: boolean;
  /** Raw provider hint from Composio — MUST be masked before persistence. */
  providerHint: string | null;
}

export interface ComposioConnectApi {
  /**
   * POST /connected_accounts/link. Returns the hosted redirect plus the
   * connected-account id Composio pre-allocates for the flow; the callback
   * re-fetches that account server-to-server to finalize. The id is not a
   * credential, but it still rides only inside the encrypted state cookie so
   * the callback cannot be pointed at another user's account.
   */
  initiateConnectLink(
    userId: string,
    toolkitSlug: string,
    opts: { callbackUrl: string },
  ): Promise<{ redirectUrl: string; connectedAccountId: string }>;
  /**
   * Whether the toolkit has anything to connect at all.
   *
   * NO_AUTH toolkits (Instacart, Hacker News, Yelp …) have no provider app to
   * authorize: /connected_accounts/link has no flow to hand back, so a connect
   * attempt fails with an error that reads as "this app is broken" instead of
   * "this app is already usable". Best effort — an unreachable catalog answers
   * true and the flow proceeds as before.
   */
  toolkitRequiresConnection(toolkitSlug: string): Promise<boolean>;
  /** GET /connected_accounts/{id} — the account the link flow allocated. */
  fetchConnectedAccount(connectedAccountId: string): Promise<CompletedConnectedAccount>;
  /**
   * PATCH /connected_accounts/{id}/status — enable/disable.
   * Verified 2026-08-26: body is exactly `{ enabled: boolean }`; the API
   * refuses (409) unless the account is ACTIVE.
   * NOTE (verified 2026-08-26): there is NO separate revoke endpoint in v3 —
   * POST /connected_accounts/{id}/revoke 404s and is absent from the OpenAPI
   * spec. Disconnecting is DELETE /connected_accounts/{id}, which the
   * ownership-verifying client layer performs.
   */
  setConnectedAccountStatus(connectedAccountId: string, enabled: boolean): Promise<void>;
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

function parseCompletedAccount(json: unknown, path: string): CompletedConnectedAccount {
  // Verified 2026-08-26 against the live v3 API: this parses the flat
  // GET /connected_accounts/{id} payload (id "ca_…", user_id, toolkit.slug
  // nested, status, experimental.account_type). There is no complete_auth
  // step in the Link flow — the callback finalizes by re-fetching the
  // pre-allocated account. The `connected_account` nesting is tolerated for
  // safety; anything else fails closed with ComposioApiError.
  const container =
    isRecord(json) && isRecord(json.connected_account) ? json.connected_account : json;
  if (!isRecord(container)) {
    throw new ComposioApiError(
      "Composio complete_auth response was not an object",
      200,
      path,
    );
  }
  const id = readString(container, "id", "nanoid", "connected_account_id");
  if (id === null) {
    throw new ComposioApiError(
      "Composio complete_auth response is missing the connected account id",
      200,
      path,
    );
  }
  let toolkitSlug = readString(container, "toolkit_slug", "toolkitSlug");
  if (toolkitSlug === null && isRecord(container.toolkit)) {
    toolkitSlug = readString(container.toolkit, "slug");
  }
  // Verified 2026-08-26: the live ACL shape is `experimental.account_type`
  // ("PRIVATE" | "SHARED"); fail closed on any non-PRIVATE value. Legacy
  // spellings kept as belt-and-braces (same rule as the client layer).
  const accountType = isRecord(container.experimental)
    ? readString(container.experimental, "account_type")
    : null;
  const shared =
    (accountType !== null && accountType.toUpperCase() !== "PRIVATE") ||
    container.is_shared === true ||
    container.isShared === true ||
    readString(container, "sharing", "visibility")?.toUpperCase() === "SHARED";
  return {
    id,
    userId: readString(container, "user_id", "userId"),
    toolkitSlug,
    status: readString(container, "status"),
    shared,
    // Verified 2026-08-26: live GitHub account payloads expose NO provider
    // identity field at the top level (identity material lives only inside
    // `data`/`state`, which carry token material and are never read here), so
    // this is typically null. The variants below stay as tolerant reads for
    // other toolkits; any hit is masked before storage.
    providerHint: readString(
      container,
      "provider_account_id",
      "account_email",
      "email",
      "provider_username",
    ),
  };
}

async function requestOk(
  transport: ComposioTransport,
  req: Parameters<ComposioTransport["request"]>[0],
): Promise<unknown> {
  const response = await transport.request(req);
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
 * Production implementation over the shared transport. Mutations never
 * retry (single POST/PATCH each — same policy as the client layer).
 */
export function createComposioConnectApi(transport: ComposioTransport): ComposioConnectApi {
  // toolkit slug -> auth config id. Public project metadata, cached per API
  // instance; see resolveAuthConfigId below for why it has to exist at all.
  const authConfigIds = new Map<string, string>();

  async function resolveAuthConfigId(toolkitSlug: string): Promise<string> {
    const cached = authConfigIds.get(toolkitSlug);
    if (cached !== undefined) return cached;

    const existing = await requestOk(transport, {
      method: "GET",
      path: "/auth_configs",
      query: { toolkit_slug: toolkitSlug },
    });
    const rows = isRecord(existing) && Array.isArray(existing.items) ? existing.items : [];
    for (const row of rows) {
      const id = isRecord(row) ? readString(row, "id", "nanoid") : null;
      if (id !== null) {
        authConfigIds.set(toolkitSlug, id);
        return id;
      }
    }

    const created = await requestOk(transport, {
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
    authConfigIds.set(toolkitSlug, id);
    return id;
  }

  return {
    async initiateConnectLink(userId, toolkitSlug, opts) {
      const path = "/connected_accounts/link";
      // Verified against live v3.1 (2026-08-25). Two corrections to what the
      // unrendered docs led this code to assume:
      //  - the link keys off auth_config_id, not toolkit_slug (toolkit_slug
      //    returns 400 "Error in payload.auth_config_id: Required");
      //  - the response carries link_token + connected_account_id and NO
      //    session_uri, so completion goes through the connected account.
      //    (/connected_accounts/complete_auth does exist, but it belongs to the
      //    Sessions flow — it wants a session_uri this endpoint never issues.)
      const authConfigId = await resolveAuthConfigId(toolkitSlug);
      const json = await requestOk(transport, {
        method: "POST",
        path,
        body: {
          user_id: userId,
          auth_config_id: authConfigId,
          callback_url: opts.callbackUrl,
        },
      });
      if (!isRecord(json)) {
        throw new ComposioApiError("Composio connect-link response was not an object", 200, path);
      }
      const redirectUrl = readString(json, "redirect_url", "redirectUrl", "link_url", "url");
      const connectedAccountId = readString(
        json,
        "connected_account_id",
        "connectedAccountId",
        "id",
        "nanoid",
      );
      if (redirectUrl === null || connectedAccountId === null) {
        throw new ComposioApiError(
          "Composio connect-link response is missing redirect URL or connected account id",
          200,
          path,
        );
      }
      return { redirectUrl, connectedAccountId };
    },

    async toolkitRequiresConnection(toolkitSlug) {
      // Reuses the catalog's parser so the connect path and the Discover
      // listing can never disagree about whether an app needs an account.
      try {
        const metadata = await createComposioToolkitMetadataSource(
          transport,
        ).fetchToolkitMetadata([toolkitSlug]);
        return metadata.get(toolkitSlug.toLowerCase())?.requiresConnection ?? true;
      } catch {
        return true;
      }
    },

    async fetchConnectedAccount(connectedAccountId) {
      const path = `/connected_accounts/${encodeURIComponent(connectedAccountId)}`;
      const json = await requestOk(transport, { method: "GET", path });
      return parseCompletedAccount(json, path);
    },

    async setConnectedAccountStatus(connectedAccountId, enabled) {
      // Verified 2026-08-26 against the live v3 OpenAPI: the body is exactly
      // { enabled: boolean } and the 200 response is { success: true }.
      await requestOk(transport, {
        method: "PATCH",
        path: `/connected_accounts/${encodeURIComponent(connectedAccountId)}/status`,
        body: { enabled },
      });
    },
  };
}

// ---- Local account store (service-role Supabase) ------------------------

export interface PersonalComposioAccountRecord {
  id: string;
  userId: string;
  runtimeId: string;
  toolkitSlug: string;
  connectedAccountId: string;
  accountLabel: string | null;
  providerAccountHint: string | null;
  status: string;
  lastCheckedAt: string | null;
  createdAt: string | null;
  revokedAt: string | null;
}

export interface PersonalComposioAccountUpsert {
  userId: string;
  runtimeId: string;
  toolkitSlug: string;
  connectedAccountId: string;
  accountLabel: string | null;
  providerAccountHint: string | null;
  status: string;
}

export interface PersonalComposioAccountStore {
  upsertOwnedAccount(row: PersonalComposioAccountUpsert): Promise<void>;
  /** Rows for exactly this user, ordered by toolkit then created_at. */
  listOwnedAccounts(userId: string): Promise<PersonalComposioAccountRecord[]>;
  /** The (id, user_id) resolution — null when not owned by `userId`. */
  getOwnedAccount(accountId: string, userId: string): Promise<PersonalComposioAccountRecord | null>;
  updateOwnedAccount(
    accountId: string,
    userId: string,
    patch: Record<string, unknown>,
  ): Promise<void>;
}

const ACCOUNTS_TABLE = "personal_composio_accounts";
const ACCOUNT_COLUMNS =
  "id,user_id,runtime_id,toolkit_slug,connected_account_id,account_label,provider_account_hint,status,last_checked_at,created_at,revoked_at";

function storeUnavailable(): ConnectFlowError {
  return new ConnectFlowError("Connections are unavailable right now.", 503);
}

function toAccountRecord(row: Record<string, unknown>): PersonalComposioAccountRecord {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    runtimeId: String(row.runtime_id),
    toolkitSlug: String(row.toolkit_slug),
    connectedAccountId: String(row.connected_account_id),
    accountLabel: typeof row.account_label === "string" ? row.account_label : null,
    providerAccountHint:
      typeof row.provider_account_hint === "string" ? row.provider_account_hint : null,
    status: String(row.status),
    lastCheckedAt: typeof row.last_checked_at === "string" ? row.last_checked_at : null,
    createdAt: typeof row.created_at === "string" ? row.created_at : null,
    revokedAt: typeof row.revoked_at === "string" ? row.revoked_at : null,
  };
}

/**
 * Store over the service-role Supabase client. The service role bypasses
 * RLS, so every method here filters by user_id explicitly — that filter IS
 * the ownership boundary and must never be dropped.
 */
export function createSupabaseConnectStore(supabase: SupabaseClient): PersonalComposioAccountStore {
  return {
    async upsertOwnedAccount(row) {
      const { error } = await supabase.from(ACCOUNTS_TABLE).upsert(
        {
          user_id: row.userId,
          runtime_id: row.runtimeId,
          toolkit_slug: row.toolkitSlug,
          connected_account_id: row.connectedAccountId,
          account_label: row.accountLabel,
          provider_account_hint: row.providerAccountHint,
          status: row.status,
          last_checked_at: new Date().toISOString(),
          revoked_at: null,
        },
        { onConflict: "user_id,connected_account_id" },
      );
      if (error) throw storeUnavailable();
    },

    async listOwnedAccounts(userId) {
      const { data, error } = await supabase
        .from(ACCOUNTS_TABLE)
        .select(ACCOUNT_COLUMNS)
        .eq("user_id", userId)
        .order("toolkit_slug", { ascending: true })
        .order("created_at", { ascending: true });
      if (error) throw storeUnavailable();
      return (data ?? []).filter(isRecord).map(toAccountRecord);
    },

    async getOwnedAccount(accountId, userId) {
      const { data, error } = await supabase
        .from(ACCOUNTS_TABLE)
        .select(ACCOUNT_COLUMNS)
        .eq("id", accountId)
        .eq("user_id", userId)
        .maybeSingle();
      if (error) throw storeUnavailable();
      if (!isRecord(data)) return null;
      return toAccountRecord(data);
    },

    async updateOwnedAccount(accountId, userId, patch) {
      const { error } = await supabase
        .from(ACCOUNTS_TABLE)
        .update(patch)
        .eq("id", accountId)
        .eq("user_id", userId);
      if (error) throw storeUnavailable();
    },
  };
}

// ---- Handler dependency wiring ------------------------------------------

export interface ConnectIdentity {
  userId: string;
}

export type EnabledComposioConfig = Extract<PersonalComposioConfig, { enabled: true }>;

/** Ownership-verifying subset of the phase-1 client used by the handlers. */
// executeTool is here for exactly one caller: the post-connect identity probe.
// It is the same ownership-verifying client, so the probe cannot be aimed at an
// account the caller does not own — fetchOwnedAccount runs inside executeTool
// before anything reaches the provider.
export type OwnershipVerifyingClient = Pick<
  PersonalComposioClient,
  "getConnectedAccount" | "deleteConnectedAccount" | "executeTool"
>;

export interface ConnectHandlerDeps {
  /** requireDashboardIdentity() in production; throws objects with `status`. */
  requireIdentity(): Promise<ConnectIdentity>;
  getConfig(): PersonalComposioConfig;
  /** resolvePersonalRuntimeId for the authenticated caller. */
  resolveRuntimeId(): Promise<string | null>;
  createApi(config: EnabledComposioConfig): ComposioConnectApi;
  createClient(config: EnabledComposioConfig): OwnershipVerifyingClient;
  createStore(): PersonalComposioAccountStore;
  /** Overridable clock / nonce for tests. */
  now?(): number;
  nonce?(): string;
  /** Test-only catalog override; defaults to the seeded policy catalog. */
  catalog?: readonly ToolPolicyEntry[];
}

export interface ConnectCookieSpec {
  name: string;
  value: string;
  maxAgeSeconds: number;
}

export interface ConnectJsonResult {
  kind: "json";
  status: number;
  body: Record<string, unknown>;
  setCookie?: ConnectCookieSpec;
}

export interface ConnectRedirectResult {
  kind: "redirect";
  path: string;
  clearCookie: boolean;
}

function json(
  status: number,
  body: Record<string, unknown>,
  setCookie?: ConnectCookieSpec,
): ConnectJsonResult {
  return setCookie === undefined
    ? { kind: "json", status, body }
    : { kind: "json", status, body, setCookie };
}

function hasNumericStatus(error: unknown): error is Error & { status: number } {
  return (
    error instanceof Error &&
    typeof (error as { status?: unknown }).status === "number"
  );
}

/** Maps any thrown error to a browser-safe JSON result. */
function toErrorResult(error: unknown): ConnectJsonResult {
  if (error instanceof ConnectFlowError) {
    return json(error.status, { error: error.message });
  }
  if (
    error instanceof ComposioOwnershipError ||
    error instanceof ComposioSharedAccountError
  ) {
    // Never confirm a foreign account's existence.
    return json(404, { error: "Unknown account." });
  }
  if (error instanceof ComposioApiError || error instanceof ComposioTimeoutError) {
    return json(502, { error: "The connection service is unreachable right now." });
  }
  if (hasNumericStatus(error)) {
    // DashboardAuthError and friends carry their own status + safe message.
    return json(error.status, { error: error.message });
  }
  return json(502, { error: "Connections are unavailable right now." });
}

function requireEnabledConfig(deps: ConnectHandlerDeps): EnabledComposioConfig {
  const config = deps.getConfig();
  if (!config.enabled) {
    throw new ConnectFlowError("Not found.", 404);
  }
  return config;
}

/** Maps a Composio account status onto the local status enum. */
export function mapComposioStatus(
  raw: string | null,
  fallback: "active" | "disabled" | "revoked" | "error" = "active",
): "active" | "disabled" | "revoked" | "error" {
  if (raw === null) return fallback;
  switch (raw.toUpperCase()) {
    case "ACTIVE":
    case "CONNECTED":
    case "ENABLED":
      return "active";
    case "DISABLED":
    case "INACTIVE":
    case "PAUSED":
      return "disabled";
    case "REVOKED":
    case "DELETED":
      return "revoked";
    default:
      return "error";
  }
}

function accountView(row: PersonalComposioAccountRecord): Record<string, unknown> {
  // The local row id is the only account identifier the browser ever sees;
  // the Composio connected_account_id stays server-side.
  return {
    id: row.id,
    toolkit: row.toolkitSlug,
    label: row.accountLabel,
    providerHint: row.providerAccountHint,
    status: row.status,
    createdAt: row.createdAt,
    lastCheckedAt: row.lastCheckedAt,
    revokedAt: row.revokedAt,
  };
}

// ---- POST /api/personal/composio/connect --------------------------------

export async function handleConnectPost(
  deps: ConnectHandlerDeps,
  rawBody: unknown,
): Promise<ConnectJsonResult> {
  try {
    const identity = await deps.requireIdentity();
    const config = requireEnabledConfig(deps);

    if (!isRecord(rawBody)) {
      throw new ConnectFlowError("Request body must be a JSON object.", 400);
    }
    const toolkit = typeof rawBody.toolkit === "string" ? rawBody.toolkit.trim() : "";
    // Any well-formed toolkit slug may be connected — the owner reaches
    // Composio's whole catalog, and per-tool risk is decided at execution time
    // (reads run, unreviewed writes need approval). Only a toolkit the catalog
    // blocks outright is refused here.
    if (!TOOLKIT_SLUG_PATTERN.test(toolkit) || blockedToolkitSlugs(deps.catalog).has(toolkit)) {
      throw new ConnectFlowError("That toolkit is not available to connect.", 422);
    }
    let label: string | undefined;
    if (rawBody.label !== undefined) {
      if (typeof rawBody.label !== "string" || rawBody.label.trim().length === 0) {
        throw new ConnectFlowError("Label must be a non-empty string.", 422);
      }
      label = rawBody.label.trim();
      if (label.length > MAX_LABEL_LENGTH) {
        throw new ConnectFlowError(
          `Label must be at most ${MAX_LABEL_LENGTH} characters.`,
          422,
        );
      }
    }

    const runtimeId = await deps.resolveRuntimeId();
    if (runtimeId === null) {
      throw new ConnectFlowError("Your Personal Saad is not ready yet.", 409);
    }

    const composioUserId = derivePersonalComposioUserId(config.idSalt, identity.userId);
    const api = deps.createApi(config);
    if (!(await api.toolkitRequiresConnection(toolkit))) {
      throw new ConnectFlowError(
        "This app needs no connection — Saad can use it already.",
        422,
      );
    }
    const { redirectUrl, connectedAccountId } = await api.initiateConnectLink(
      composioUserId,
      toolkit,
      { callbackUrl: `${config.callbackOrigin}${CONNECT_CALLBACK_ROUTE}` },
    );

    // Persist NOTHING yet: the account row is created only by the verified
    // callback. The pending state rides the encrypted single-use cookie.
    const nowSeconds = Math.floor((deps.now?.() ?? Date.now()) / 1000);
    const state: ConnectState = {
      v: 1,
      userId: identity.userId,
      runtimeId,
      toolkit,
      connectedAccountId,
      nonce: deps.nonce?.() ?? randomBytes(16).toString("base64url"),
      iat: nowSeconds,
      exp: nowSeconds + CONNECT_STATE_TTL_SECONDS,
      ...(label !== undefined ? { label } : {}),
    };
    return json(
      200,
      { redirectUrl },
      {
        name: CONNECT_COOKIE_NAME,
        value: encryptConnectState(config.idSalt, state),
        maxAgeSeconds: CONNECT_STATE_TTL_SECONDS,
      },
    );
  } catch (error) {
    return toErrorResult(error);
  }
}

// ---- GET /api/personal/composio/callback --------------------------------

/**
 * Finalizes a Connect Link. Always redirects; the cookie is cleared on every
 * outcome that reached decryption (single use). Order of checks:
 * cookie present → decrypt+expiry → authenticated identity → identity MUST
 * equal the cookie's user (session-fixation guard) → complete_auth →
 * ownership verified locally AND via the client layer → upsert → success.
 * Nothing is persisted on any failure path.
 */
export async function handleConnectCallback(
  deps: ConnectHandlerDeps,
  cookieValue: string | null,
): Promise<ConnectRedirectResult> {
  const fail = (path: string): ConnectRedirectResult => ({
    kind: "redirect",
    path,
    clearCookie: true,
  });

  let config: EnabledComposioConfig;
  try {
    config = requireEnabledConfig(deps);
  } catch {
    return fail(CONNECT_ERROR_REDIRECT);
  }

  if (typeof cookieValue !== "string" || cookieValue.length === 0) {
    return fail(CONNECT_ERROR_REDIRECT);
  }

  let state: ConnectState;
  try {
    state = decryptConnectState(config.idSalt, cookieValue, deps.now?.() ?? Date.now());
  } catch {
    return fail(CONNECT_ERROR_REDIRECT);
  }

  let identity: ConnectIdentity;
  try {
    identity = await deps.requireIdentity();
  } catch {
    return fail(CONNECT_ERROR_REDIRECT);
  }

  // Session-fixation guard: the browser completing the flow must be
  // authenticated as the SAME user who started it. A mismatch performs no
  // Composio call and persists nothing.
  if (identity.userId !== state.userId) {
    return fail(CONNECT_ERROR_REDIRECT);
  }

  try {
    const composioUserId = derivePersonalComposioUserId(config.idSalt, identity.userId);
    const api = deps.createApi(config);
    const completed = await api.fetchConnectedAccount(state.connectedAccountId);

    // Local assertions on the fetched account...
    if (completed.userId !== composioUserId) {
      throw new ComposioOwnershipError(completed.id);
    }
    if (completed.shared) {
      throw new ComposioSharedAccountError(completed.id);
    }
    if (completed.toolkitSlug !== state.toolkit) {
      throw new ConnectFlowError("The connected account does not match the request.", 409);
    }
    // ...AND the client-layer re-fetch (throws ComposioOwnershipError /
    // ComposioSharedAccountError on any mismatch). Defense in depth.
    const client = deps.createClient(config);
    const verified = await client.getConnectedAccount(completed.id, composioUserId);

    // Composio's account payload rarely names the account (see
    // parseConnectedAccount), so fall back to asking the provider itself
    // through its own about-me read. Best-effort by construction:
    // probeProviderHint never throws, and a null hint is exactly the
    // behaviour that existed before it — never a failed connect.
    const providerHint =
      completed.providerHint ??
      (await probeProviderHint(client, {
        composioUserId,
        connectedAccountId: verified.id,
        toolkitSlug: state.toolkit,
      }));

    const store = deps.createStore();
    await store.upsertOwnedAccount({
      userId: identity.userId,
      runtimeId: state.runtimeId,
      toolkitSlug: state.toolkit,
      connectedAccountId: verified.id,
      accountLabel: state.label ?? null,
      providerAccountHint: maskProviderHint(providerHint),
      status: mapComposioStatus(verified.status ?? completed.status),
    });
  } catch {
    return fail(CONNECT_FAILURE_REDIRECT);
  }

  return fail(CONNECT_SUCCESS_REDIRECT);
}

// ---- GET /api/personal/composio/accounts --------------------------------

/** At most this many identity probes per listing, so the page stays fast. */
const MAX_BACKFILL_PROBES = 4;

/**
 * Fills in the provider hint for accounts connected before the probe existed.
 *
 * Without this, every already-connected account stays nameless forever — the
 * owner sees "Gmail account" and no way to tell which mailbox, and reconnecting
 * is the only cure. (Marlon had connected Gmail twice, apparently for exactly
 * that reason.) Bounded, best-effort, and self-limiting: each success writes
 * the hint, so the work shrinks to zero after a few page loads.
 *
 * Returns the rows with hints filled where a probe succeeded.
 */
async function backfillProviderHints(
  deps: ConnectHandlerDeps,
  config: EnabledComposioConfig,
  identity: ConnectIdentity,
  rows: readonly PersonalComposioAccountRecord[],
  store: PersonalComposioAccountStore,
): Promise<PersonalComposioAccountRecord[]> {
  const candidates = rows.filter(
    (row) =>
      row.providerAccountHint === null &&
      row.status === "active" &&
      IDENTITY_TOOLS[row.toolkitSlug] !== undefined,
  );
  if (candidates.length === 0) return [...rows];

  const composioUserId = derivePersonalComposioUserId(config.idSalt, identity.userId);
  const client = deps.createClient(config);
  const filled = new Map<string, string>();

  await Promise.all(
    candidates.slice(0, MAX_BACKFILL_PROBES).map(async (row) => {
      const hint = maskProviderHint(
        await probeProviderHint(client, {
          composioUserId,
          connectedAccountId: row.connectedAccountId,
          toolkitSlug: row.toolkitSlug,
        }),
      );
      if (hint === null) return;
      filled.set(row.id, hint);
      try {
        await store.updateOwnedAccount(row.id, identity.userId, {
          provider_account_hint: hint,
        });
      } catch {
        // Serving the name we just learned matters more than persisting it;
        // the next listing simply probes again.
      }
    }),
  );

  return rows.map((row) =>
    filled.has(row.id) ? { ...row, providerAccountHint: filled.get(row.id)! } : row,
  );
}

export async function handleAccountsList(
  deps: ConnectHandlerDeps,
): Promise<ConnectJsonResult> {
  try {
    const identity = await deps.requireIdentity();
    const config = requireEnabledConfig(deps);
    const store = deps.createStore();
    const rows = await store.listOwnedAccounts(identity.userId);
    let enriched: readonly PersonalComposioAccountRecord[] = rows;
    try {
      enriched = await backfillProviderHints(deps, config, identity, rows, store);
    } catch {
      // Naming accounts is a convenience; never fail the listing over it.
    }
    return json(200, { accounts: enriched.map(accountView) });
  } catch (error) {
    return toErrorResult(error);
  }
}

// ---- /api/personal/composio/accounts/[accountId] ------------------------

/**
 * Resolves the LOCAL row by (id, user_id) — the only path from a browser-
 * supplied id to a Composio connected_account_id. Unknown or foreign ids
 * 404 before any Composio traffic.
 */
async function requireOwnedAccount(
  store: PersonalComposioAccountStore,
  identity: ConnectIdentity,
  accountId: string,
): Promise<PersonalComposioAccountRecord> {
  if (!UUID_PATTERN.test(accountId)) {
    throw new ConnectFlowError("Unknown account.", 404);
  }
  const row = await store.getOwnedAccount(accountId, identity.userId);
  if (row === null) {
    throw new ConnectFlowError("Unknown account.", 404);
  }
  return row;
}

export async function handleAccountDetail(
  deps: ConnectHandlerDeps,
  accountId: string,
): Promise<ConnectJsonResult> {
  try {
    const identity = await deps.requireIdentity();
    const config = requireEnabledConfig(deps);
    const store = deps.createStore();
    const row = await requireOwnedAccount(store, identity, accountId);

    // Refresh live status through the ownership-verifying client layer.
    const composioUserId = derivePersonalComposioUserId(config.idSalt, identity.userId);
    const client = deps.createClient(config);
    const summary = await client.getConnectedAccount(row.connectedAccountId, composioUserId);
    const status = mapComposioStatus(
      summary.status,
      row.status as "active" | "disabled" | "revoked" | "error",
    );
    const lastCheckedAt = new Date(deps.now?.() ?? Date.now()).toISOString();
    await store.updateOwnedAccount(row.id, identity.userId, {
      status,
      last_checked_at: lastCheckedAt,
    });
    return json(200, {
      account: accountView({ ...row, status, lastCheckedAt }),
    });
  } catch (error) {
    return toErrorResult(error);
  }
}

export async function handleAccountPatch(
  deps: ConnectHandlerDeps,
  accountId: string,
  rawBody: unknown,
): Promise<ConnectJsonResult> {
  try {
    const identity = await deps.requireIdentity();
    const config = requireEnabledConfig(deps);
    const action = isRecord(rawBody) ? rawBody.action : undefined;
    if (action !== "enable" && action !== "disable") {
      throw new ConnectFlowError("Unsupported account action.", 400);
    }
    const store = deps.createStore();
    const row = await requireOwnedAccount(store, identity, accountId);

    // Ownership-verify against Composio before mutating (client layer), then
    // flip the remote status and mirror it locally.
    const composioUserId = derivePersonalComposioUserId(config.idSalt, identity.userId);
    const client = deps.createClient(config);
    await client.getConnectedAccount(row.connectedAccountId, composioUserId);
    const api = deps.createApi(config);
    await api.setConnectedAccountStatus(row.connectedAccountId, action === "enable");
    const status = action === "enable" ? "active" : "disabled";
    await store.updateOwnedAccount(row.id, identity.userId, { status });
    return json(200, { status });
  } catch (error) {
    return toErrorResult(error);
  }
}

export async function handleAccountDelete(
  deps: ConnectHandlerDeps,
  accountId: string,
): Promise<ConnectJsonResult> {
  try {
    const identity = await deps.requireIdentity();
    const config = requireEnabledConfig(deps);
    const store = deps.createStore();
    const row = await requireOwnedAccount(store, identity, accountId);

    const composioUserId = derivePersonalComposioUserId(config.idSalt, identity.userId);
    const client = deps.createClient(config);
    // Ownership-verify, then delete the Composio account
    // (deleteConnectedAccount re-verifies ownership before DELETE). Verified
    // 2026-08-26: v3 has no separate revoke endpoint — DELETE
    // /connected_accounts/{id} is the disconnect surface, so deletion IS the
    // revocation step here.
    await client.getConnectedAccount(row.connectedAccountId, composioUserId);
    await client.deleteConnectedAccount(row.connectedAccountId, composioUserId);

    const revokedAt = new Date(deps.now?.() ?? Date.now()).toISOString();
    await store.updateOwnedAccount(row.id, identity.userId, {
      status: "revoked",
      revoked_at: revokedAt,
    });
    return json(200, { status: "revoked" });
  } catch (error) {
    return toErrorResult(error);
  }
}
