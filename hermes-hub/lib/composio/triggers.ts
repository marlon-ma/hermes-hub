// Opt-in personal trigger automations for the Composio platform (plan Task 12,
// review doc §2.4 + §3b). All logic lives here; the three route files
// (app/api/personal/composio/triggers{,/[triggerId]} and
// app/api/webhooks/composio) are thin wrappers that inject server-only
// dependencies. This module is pure by injection: no environment reads, no
// server-only imports, driven by the Node test runner with fake
// client/store/rail objects.
//
// Security posture (SECURITY PRIME DIRECTIVE):
// - The browser supplies only a LOCAL account row id and a recipe key. The
//   account row is resolved by (id, user_id) FIRST; a foreign or unknown id is
//   a 404 with zero Composio calls. Trigger row ids resolve by
//   (id, user_id) the same way for PATCH/DELETE.
// - The webhook route trusts NOTHING in the event: metadata
//   trigger_id/trigger_slug/connected_account_id are claims checked against
//   the local `personal_composio_triggers` row, which is the authority. Any
//   mismatch, unknown row, disabled row, or revoked/foreign account drops the
//   event with a bare 202 — no error detail ever reaches the caller — and the
//   event is queued ONLY to the row owner's Personal Runtime.
// - Payloads are minimized to the recipe's field allowlist (deep-pick of
//   primitive leaves) with a hard 8 KB post-minimization ceiling; bodies,
//   emails, and other bulk content are structurally excluded by
//   validateRecipes().
//
// DELIVERY RAIL JOIN POINT (review doc §2.4: reuse, don't reinvent):
// The existing personal trigger rail is: `personal_triggers` definition row →
// `personal_runtime_ops` op `trigger_create` (worker runs `hermes webhook
// subscribe <name>` inside the owner's container) → Hub ingress enqueues
// `personal_trigger_fires` rows → the host worker's TriggerFireRelay
// (runtime-worker/personal_channels.py) claims fires BY RUNTIME_ID for the
// runtimes it serves and replays each payload into the owning container via
// `hermes webhook test <name> --payload …`.
// Composio triggers ride that exact rail: creating one provisions a companion
// `personal_triggers` row (name `composio-…`) plus the standard
// `trigger_create` op, and the verified+minimized webhook event is enqueued as
// a normal `personal_trigger_fires` row against that companion (satisfying its
// FK) with the owner's runtime_id. No parallel queue, no worker changes: the
// worker cannot deliver a fire to any runtime it does not serve, and the
// fires row's runtime_id comes from the owner's row, never from the event.
// The companion's ingress secret hash is random and thrown away — the public
// /api/hooks/t/{id} path can therefore never authenticate for it; Composio
// events enter only through the signature-verified /api/webhooks/composio
// route (service role writes the fire row directly).

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import type { SupabaseClient } from "@supabase/supabase-js";

import type { PersonalComposioClient } from "./client.ts";
import { ComposioApiError, ComposioOwnershipError, ComposioSharedAccountError } from "./client.ts";
import type { PersonalComposioConfig } from "./config-core.ts";
import { ConnectFlowError } from "./connect.ts";
import type {
  EnabledComposioConfig,
  PersonalComposioAccountRecord,
  PersonalComposioAccountStore,
} from "./connect.ts";
import { derivePersonalComposioUserId } from "./identity.ts";
import { PERSONAL_TOOL_POLICY_CATALOG } from "./policy-catalog.ts";
import type { ToolPolicyEntry } from "./policy.ts";
import { catalogToolkitSlugs } from "./session.ts";
import { ComposioTimeoutError } from "./transport.ts";

// ---- Limits and shared constants ----------------------------------------

/** Hard ceiling on a minimized event payload (bytes of canonical JSON). */
export const MAX_EVENT_BYTES = 8192;
/** Per-trigger-row delivery cap (plan Task 12 rate limiting). */
export const TRIGGER_EVENTS_PER_HOUR = 60;
/** Signed-timestamp tolerance for webhook verification (± seconds). */
export const WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS = 300;
/** Replay-guard memory horizon: event ids are rejected for 24 h. */
export const REPLAY_TTL_MS = 24 * 60 * 60 * 1000;
/** Ceiling on user-supplied trigger config (bytes of canonical JSON). */
const MAX_TRIGGER_CONFIG_BYTES = 2048;
/** Raw webhook bodies above this are refused before verification. */
export const MAX_WEBHOOK_BODY_BYTES = 262144;

const UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const RECIPE_KEY_PATTERN = /^[a-z0-9][a-z0-9-]{1,47}$/;
/** Mirrors the personal_composio_triggers.trigger_slug CHECK constraint. */
const TRIGGER_SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/;
const FIELD_PATH_PATTERN = /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/;
/** Companion personal_triggers name constraint (TRIGGER_NAME_PATTERN). */
const RAIL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{1,47}$/;

/**
 * Field-path segments that may never appear in a recipe allowlist: bulk or
 * personal content stays with the provider (plan: never bodies/emails).
 */
const FORBIDDEN_FIELD_SEGMENTS = new Set([
  "body",
  "bodies",
  "content",
  "email",
  "emails",
  "text",
  "token",
  "secret",
  "password",
]);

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

function canonicalBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8");
}

// ---- Trigger recipes (reviewed registry, GitHub pilot) -------------------

export interface TriggerRecipe {
  /** Stable Hermes recipe key, e.g. "github-issue-assigned-to-me". */
  key: string;
  /** Composio toolkit slug — must be non-blocked in the policy catalog. */
  toolkit: string;
  /** Composio trigger slug (GITHUB_* convention). */
  triggerSlug: string;
  name: string;
  description: string;
  /**
   * Exact payload fields (dot paths) delivered to the owner's runtime.
   * Everything else is stripped by minimizeEventPayload — this list IS the
   * privacy contract the automation UI shows.
   */
  fields: readonly string[];
  defaultConfig: Record<string, unknown>;
  /**
   * Config keys the user MUST supply as non-empty strings before the trigger
   * can be created (each must also appear in defaultConfig). Verified
   * 2026-08-26: the live GitHub webhook trigger config schema requires
   * `owner` and `repo` — a subscription without them is refused upstream.
   */
  requiredConfigKeys?: readonly string[];
}

/**
 * Reviewed trigger slugs per toolkit. A recipe may only use a slug listed
 * here — the registry equivalent of the tool policy's deny-by-default rule.
 * Verified 2026-08-26 against the live trigger catalog
 * (`GET /triggers_types?toolkit_slugs=github`): both slugs exist and are
 * `type: "webhook"` triggers.
 */
const ALLOWED_TRIGGER_SLUGS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["github", new Set(["GITHUB_ISSUE_ADDED_EVENT", "GITHUB_PULL_REQUEST_EVENT"])],
]);

/**
 * GitHub pilot seed (plan Task 12 / review doc §4 rollout order).
 *
 * Verified 2026-08-26 against `GET /triggers_types/{slug}`: Composio delivers
 * a FLAT, normalized payload — NOT the raw GitHub webhook shape the original
 * recipes assumed (there is no repository.full_name / issue.* / assignee.* /
 * requested_reviewer.*, so those paths would have minimized every event to an
 * empty object). Live payload fields: action, number, title, url, createdBy,
 * createdAt (+ issue_id for issues; `description` exists but stays excluded —
 * bulk content remains with the provider). The payload carries no assignee or
 * reviewer identity, so "assigned to me" / "review requested" narrowing is
 * not possible with these webhook triggers; the recipes now describe what
 * actually fires. Config schema requires `owner` + `repo` (one repository per
 * subscription).
 */
export const TRIGGER_RECIPES: readonly TriggerRecipe[] = [
  {
    key: "github-issue-activity",
    toolkit: "github",
    triggerSlug: "GITHUB_ISSUE_ADDED_EVENT",
    name: "Issue activity",
    description:
      "Fires when an issue is opened or updated in a repository you choose.",
    fields: ["action", "issue_id", "number", "title", "url", "createdBy", "createdAt"],
    defaultConfig: { owner: "", repo: "" },
    requiredConfigKeys: ["owner", "repo"],
  },
  {
    key: "github-pull-request-activity",
    toolkit: "github",
    triggerSlug: "GITHUB_PULL_REQUEST_EVENT",
    name: "Pull request activity",
    description:
      "Fires when a pull request is opened or updated in a repository you choose.",
    fields: ["action", "number", "title", "url", "createdBy", "createdAt"],
    defaultConfig: { owner: "", repo: "" },
    requiredConfigKeys: ["owner", "repo"],
  },
];

/**
 * Structural validation of the recipe registry, run at import time and from
 * tests. A recipe whose toolkit is absent/blocked in the policy catalog, whose
 * slug is not in the reviewed allowlist, or whose field allowlist could carry
 * bulk content is a build error — never a runtime surprise.
 */
export function validateRecipes(
  recipes: readonly TriggerRecipe[] = TRIGGER_RECIPES,
  catalog: readonly ToolPolicyEntry[] = PERSONAL_TOOL_POLICY_CATALOG,
): void {
  const approvedToolkits = catalogToolkitSlugs(catalog);
  const seenKeys = new Set<string>();
  for (const recipe of recipes) {
    const label = `Composio trigger recipe "${recipe.key}"`;
    if (!RECIPE_KEY_PATTERN.test(recipe.key)) {
      throw new Error(`${label}: key must match ${RECIPE_KEY_PATTERN}`);
    }
    if (seenKeys.has(recipe.key)) {
      throw new Error(`${label}: duplicate key`);
    }
    seenKeys.add(recipe.key);
    if (!approvedToolkits.has(recipe.toolkit)) {
      throw new Error(
        `${label}: toolkit "${recipe.toolkit}" is not non-blocked in the policy catalog`,
      );
    }
    if (!TRIGGER_SLUG_PATTERN.test(recipe.triggerSlug)) {
      throw new Error(`${label}: trigger slug is malformed`);
    }
    if (!ALLOWED_TRIGGER_SLUGS.get(recipe.toolkit)?.has(recipe.triggerSlug)) {
      throw new Error(
        `${label}: trigger slug "${recipe.triggerSlug}" is not in the reviewed allowlist`,
      );
    }
    if (recipe.name.trim().length === 0 || recipe.description.trim().length === 0) {
      throw new Error(`${label}: name and description are required`);
    }
    if (recipe.fields.length === 0) {
      throw new Error(`${label}: field allowlist must not be empty`);
    }
    for (const field of recipe.fields) {
      if (!FIELD_PATH_PATTERN.test(field)) {
        throw new Error(`${label}: field path "${field}" is malformed`);
      }
      for (const segment of field.split(".")) {
        if (FORBIDDEN_FIELD_SEGMENTS.has(segment.toLowerCase())) {
          throw new Error(
            `${label}: field path "${field}" may carry bulk/personal content and is forbidden`,
          );
        }
      }
    }
    if (!isRecord(recipe.defaultConfig)) {
      throw new Error(`${label}: defaultConfig must be an object`);
    }
    for (const value of Object.values(recipe.defaultConfig)) {
      if (isRecord(value) || Array.isArray(value)) {
        throw new Error(`${label}: defaultConfig values must be primitives`);
      }
    }
    if (canonicalBytes(recipe.defaultConfig) > MAX_TRIGGER_CONFIG_BYTES) {
      throw new Error(`${label}: defaultConfig exceeds ${MAX_TRIGGER_CONFIG_BYTES} bytes`);
    }
    for (const key of recipe.requiredConfigKeys ?? []) {
      if (!(key in recipe.defaultConfig)) {
        throw new Error(`${label}: required config key "${key}" is not in defaultConfig`);
      }
    }
  }
}

// ---- Webhook signature verification --------------------------------------

export type WebhookVerification =
  | { ok: true; headerEventId: string | null }
  | { ok: false; reason: "missing_signature" | "bad_signature" | "timestamp_out_of_tolerance" };

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/** Standard-webhooks secrets are often "whsec_<base64>"; accept both forms. */
function signingKey(secret: string): Buffer {
  if (secret.startsWith("whsec_")) {
    try {
      const decoded = Buffer.from(secret.slice("whsec_".length), "base64");
      if (decoded.length > 0) return decoded;
    } catch {
      // fall through to raw bytes
    }
  }
  return Buffer.from(secret, "utf8");
}

/**
 * Verifies a Composio webhook delivery against the RAW request body, before
 * any parsing (security invariant 10).
 *
 * Verified 2026-08-26 against Composio's webhook docs: deliveries carry the
 * standard-webhooks triplet — `webhook-id` / `webhook-timestamp` /
 * `webhook-signature: v1,<base64(HMAC-SHA256(secret, "{id}.{ts}.{body}"))>`
 * (multiple space-separated `v1,…` entries allowed) — with a documented
 * 300-second tolerance and a plain-string secret (COMPOSIO_WEBHOOK_SECRET;
 * the whsec_ decode in signingKey covers the standard-webhooks secret form
 * too). Path 1 below is that scheme. End-to-end confirmation against a real
 * delivery still lands with the Gate D dashboard webhook registration.
 * Path 2 — a single hex HMAC-SHA256 of the body in `x-composio-signature`
 * (or `x-webhook-signature` / `x-signature`) — is NOT a documented Composio
 * scheme and stays a testing-only opt-in.
 * Every comparison is constant-time. Anything else fails closed.
 */
export function verifyWebhookSignature(
  rawBody: string,
  headers: Record<string, string | undefined>,
  secret: string,
  nowMs: number,
  allowUntimedFallback = false,
): WebhookVerification {
  const h: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value === "string") h[name.toLowerCase()] = value;
  }

  const id = h["webhook-id"];
  const timestamp = h["webhook-timestamp"];
  const signature = h["webhook-signature"];
  if (id !== undefined && timestamp !== undefined && signature !== undefined) {
    if (!/^\d{1,12}$/.test(timestamp)) {
      return { ok: false, reason: "timestamp_out_of_tolerance" };
    }
    const skewSeconds = Math.abs(Math.floor(nowMs / 1000) - Number(timestamp));
    if (skewSeconds > WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS) {
      return { ok: false, reason: "timestamp_out_of_tolerance" };
    }
    const expected = createHmac("sha256", signingKey(secret))
      .update(`${id}.${timestamp}.${rawBody}`, "utf8")
      .digest("base64");
    for (const entry of signature.split(/\s+/)) {
      const [version, value] = entry.split(",", 2);
      if (version === "v1" && typeof value === "string" && safeEqual(value, expected)) {
        return { ok: true, headerEventId: id };
      }
    }
    return { ok: false, reason: "bad_signature" };
  }

  const fallback =
    h["x-composio-signature"] ?? h["x-webhook-signature"] ?? h["x-signature"];
  // The plain body-only HMAC carries no timestamp/id, so a captured delivery
  // is replayable once the in-memory dedupe is defeated (process restart, or a
  // newer event advancing last_event_id past it). Fail closed by default: only
  // the timestamped standard-webhooks path — Composio's documented scheme
  // (verified 2026-08-26) — is accepted in production. The untimed fallback
  // stays opt-in (COMPOSIO_WEBHOOK_ALLOW_UNTIMED_FALLBACK) for pre-Gate-A
  // testing only.
  if (fallback !== undefined && allowUntimedFallback) {
    const expectedHex = createHmac("sha256", Buffer.from(secret, "utf8"))
      .update(rawBody, "utf8")
      .digest("hex");
    const provided = fallback.replace(/^sha256=/, "").toLowerCase();
    if (safeEqual(provided, expectedHex)) {
      return { ok: true, headerEventId: null };
    }
    return { ok: false, reason: "bad_signature" };
  }

  return { ok: false, reason: "missing_signature" };
}

// ---- Replay guard and rate limiter (in-memory, per process) ---------------

export interface ReplayGuard {
  /** Returns true when the id was already seen inside the TTL; marks it. */
  check(eventId: string, nowMs: number): boolean;
}

export function createReplayGuard(capacity = 10000, ttlMs = REPLAY_TTL_MS): ReplayGuard {
  // Map preserves insertion order → the first key is the least recently seen.
  const seen = new Map<string, number>();
  return {
    check(eventId, nowMs) {
      const at = seen.get(eventId);
      if (at !== undefined && nowMs - at < ttlMs) {
        return true;
      }
      seen.delete(eventId);
      seen.set(eventId, nowMs);
      while (seen.size > capacity) {
        const oldest = seen.keys().next().value;
        if (oldest === undefined) break;
        seen.delete(oldest);
      }
      return false;
    },
  };
}

export interface TriggerRateLimiter {
  /** Sliding one-hour window per key; false when the cap is exhausted. */
  allow(key: string, nowMs: number): boolean;
}

export function createTriggerRateLimiter(
  maxPerHour = TRIGGER_EVENTS_PER_HOUR,
): TriggerRateLimiter {
  const buckets = new Map<string, number[]>();
  const HOUR_MS = 60 * 60 * 1000;
  return {
    allow(key, nowMs) {
      const stamps = (buckets.get(key) ?? []).filter((at) => nowMs - at < HOUR_MS);
      if (stamps.length >= maxPerHour) {
        buckets.set(key, stamps);
        return false;
      }
      stamps.push(nowMs);
      buckets.set(key, stamps);
      return true;
    },
  };
}

// ---- Payload minimization -------------------------------------------------

function pickPath(source: Record<string, unknown>, path: string): unknown {
  let cursor: unknown = source;
  for (const segment of path.split(".")) {
    if (!isRecord(cursor)) return undefined;
    cursor = cursor[segment];
  }
  // Only primitive leaves survive: a path that lands on an object/array could
  // smuggle arbitrary provider subtrees past the allowlist.
  if (
    typeof cursor === "string" ||
    typeof cursor === "number" ||
    typeof cursor === "boolean" ||
    cursor === null
  ) {
    return cursor;
  }
  return undefined;
}

function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const segments = path.split(".");
  let cursor = target;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const segment = segments[i];
    const next = cursor[segment];
    if (isRecord(next)) {
      cursor = next;
    } else {
      const created: Record<string, unknown> = {};
      cursor[segment] = created;
      cursor = created;
    }
  }
  cursor[segments[segments.length - 1]] = value;
}

/**
 * Deep-picks exactly the recipe's allowlisted primitive fields out of a raw
 * provider payload. Returns null (caller drops the event) when the payload is
 * not an object or the minimized result still exceeds MAX_EVENT_BYTES.
 */
export function minimizeEventPayload(
  payload: unknown,
  fields: readonly string[],
): Record<string, unknown> | null {
  if (!isRecord(payload)) return null;
  const minimized: Record<string, unknown> = {};
  for (const field of fields) {
    const value = pickPath(payload, field);
    if (value !== undefined) setPath(minimized, field, value);
  }
  if (canonicalBytes(minimized) > MAX_EVENT_BYTES) return null;
  return minimized;
}

// ---- Trigger row store (service-role Supabase) ----------------------------

export interface PersonalComposioTriggerRecord {
  id: string;
  userId: string;
  runtimeId: string;
  connectedAccountId: string;
  toolkitSlug: string;
  triggerSlug: string;
  enabled: boolean;
  config: Record<string, unknown>;
  /** Remote Composio trigger-instance id; null when never registered remotely. */
  composioTriggerId: string | null;
  lastEventAt: string | null;
  failureCount: number;
  createdAt: string | null;
}

export interface PersonalComposioTriggerInsert {
  userId: string;
  runtimeId: string;
  connectedAccountId: string;
  toolkitSlug: string;
  triggerSlug: string;
  enabled: boolean;
  config: Record<string, unknown>;
  /** Remote Composio trigger-instance id returned by client.createTrigger. */
  composioTriggerId: string;
}

export interface WebhookAccountRecord {
  id: string;
  userId: string;
  runtimeId: string;
  status: string;
}

export interface PersonalComposioTriggerStore {
  /** Insert; a (user, account, recipe/slug) duplicate throws a 409. */
  insertTrigger(row: PersonalComposioTriggerInsert): Promise<PersonalComposioTriggerRecord>;
  listOwnedTriggers(userId: string): Promise<PersonalComposioTriggerRecord[]>;
  /** (id, user_id) resolution — null when not owned by `userId`. */
  getOwnedTrigger(
    triggerId: string,
    userId: string,
  ): Promise<PersonalComposioTriggerRecord | null>;
  updateOwnedTrigger(
    triggerId: string,
    userId: string,
    patch: Record<string, unknown>,
  ): Promise<void>;
  deleteOwnedTrigger(triggerId: string, userId: string): Promise<void>;
  /** Webhook resolution by the Composio trigger-instance id claim. */
  findByComposioTriggerId(
    composioTriggerId: string,
  ): Promise<PersonalComposioTriggerRecord | null>;
  /** Webhook fallback resolution by (slug, connected account) claims. */
  findBySlugAndAccount(
    triggerSlug: string,
    connectedAccountId: string,
  ): Promise<PersonalComposioTriggerRecord | null>;
  /**
   * Ownership authority for webhook events: the LOCAL account row for a
   * Composio connected-account id (unscoped lookup — the caller compares
   * userId/runtimeId/status against the trigger row).
   */
  getAccountByConnectedAccountId(
    connectedAccountId: string,
  ): Promise<WebhookAccountRecord | null>;
}

const TRIGGERS_TABLE = "personal_composio_triggers";
const TRIGGER_COLUMNS =
  "id,user_id,runtime_id,connected_account_id,toolkit_slug,trigger_slug,enabled,config,composio_trigger_id,last_event_at,failure_count,created_at";

/** Internal config keys on the trigger row (control-plane ids only). */
const CONFIG_RECIPE_KEY = "recipe_key";
const CONFIG_LOCAL_ACCOUNT_ID = "local_account_id";
const CONFIG_COMPOSIO_TRIGGER_ID = "composio_trigger_id";
const CONFIG_RAIL_TRIGGER_ID = "rail_trigger_id";
const CONFIG_RAIL_TRIGGER_NAME = "rail_trigger_name";
const CONFIG_LAST_EVENT_ID = "last_event_id";
const CONFIG_SETTINGS = "settings";

function storeUnavailable(): ConnectFlowError {
  return new ConnectFlowError("Automations are unavailable right now.", 503);
}

function duplicateTrigger(): ConnectFlowError {
  return new ConnectFlowError("You already have this automation for that account.", 409);
}

function toTriggerRecord(row: Record<string, unknown>): PersonalComposioTriggerRecord {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    runtimeId: String(row.runtime_id),
    connectedAccountId: String(row.connected_account_id),
    toolkitSlug: String(row.toolkit_slug),
    triggerSlug: String(row.trigger_slug),
    enabled: row.enabled === true,
    config: isRecord(row.config) ? row.config : {},
    composioTriggerId:
      typeof row.composio_trigger_id === "string" ? row.composio_trigger_id : null,
    lastEventAt: typeof row.last_event_at === "string" ? row.last_event_at : null,
    failureCount: typeof row.failure_count === "number" ? row.failure_count : 0,
    createdAt: typeof row.created_at === "string" ? row.created_at : null,
  };
}

/**
 * Store over the service-role Supabase client. The service role bypasses RLS,
 * so the explicit user_id filters below ARE the ownership boundary for the
 * user-facing methods; the two webhook find methods are deliberately unscoped
 * because the webhook has no browser identity — the handler compares the
 * resolved row's owner against the account row before anything is enqueued.
 */
export function createSupabaseTriggerStore(
  supabase: SupabaseClient,
): PersonalComposioTriggerStore {
  return {
    async insertTrigger(row) {
      const { data, error } = await supabase
        .from(TRIGGERS_TABLE)
        .insert({
          user_id: row.userId,
          runtime_id: row.runtimeId,
          connected_account_id: row.connectedAccountId,
          toolkit_slug: row.toolkitSlug,
          trigger_slug: row.triggerSlug,
          enabled: row.enabled,
          config: row.config,
          composio_trigger_id: row.composioTriggerId,
        })
        .select(TRIGGER_COLUMNS)
        .single();
      if (error) {
        if (error.code === "23505") throw duplicateTrigger();
        throw storeUnavailable();
      }
      if (!isRecord(data)) throw storeUnavailable();
      return toTriggerRecord(data);
    },

    async listOwnedTriggers(userId) {
      const { data, error } = await supabase
        .from(TRIGGERS_TABLE)
        .select(TRIGGER_COLUMNS)
        .eq("user_id", userId)
        .order("created_at", { ascending: false });
      if (error) throw storeUnavailable();
      return (data ?? []).filter(isRecord).map(toTriggerRecord);
    },

    async getOwnedTrigger(triggerId, userId) {
      const { data, error } = await supabase
        .from(TRIGGERS_TABLE)
        .select(TRIGGER_COLUMNS)
        .eq("id", triggerId)
        .eq("user_id", userId)
        .maybeSingle();
      if (error) throw storeUnavailable();
      if (!isRecord(data)) return null;
      return toTriggerRecord(data);
    },

    async updateOwnedTrigger(triggerId, userId, patch) {
      const { error } = await supabase
        .from(TRIGGERS_TABLE)
        .update(patch)
        .eq("id", triggerId)
        .eq("user_id", userId);
      if (error) throw storeUnavailable();
    },

    async deleteOwnedTrigger(triggerId, userId) {
      const { error } = await supabase
        .from(TRIGGERS_TABLE)
        .delete()
        .eq("id", triggerId)
        .eq("user_id", userId);
      if (error) throw storeUnavailable();
    },

    async findByComposioTriggerId(composioTriggerId) {
      const { data, error } = await supabase
        .from(TRIGGERS_TABLE)
        .select(TRIGGER_COLUMNS)
        .eq(`config->>${CONFIG_COMPOSIO_TRIGGER_ID}`, composioTriggerId)
        .limit(1)
        .maybeSingle();
      if (error) throw storeUnavailable();
      if (!isRecord(data)) return null;
      return toTriggerRecord(data);
    },

    async findBySlugAndAccount(triggerSlug, connectedAccountId) {
      const { data, error } = await supabase
        .from(TRIGGERS_TABLE)
        .select(TRIGGER_COLUMNS)
        .eq("trigger_slug", triggerSlug)
        .eq("connected_account_id", connectedAccountId)
        .limit(1)
        .maybeSingle();
      if (error) throw storeUnavailable();
      if (!isRecord(data)) return null;
      return toTriggerRecord(data);
    },

    async getAccountByConnectedAccountId(connectedAccountId) {
      const { data, error } = await supabase
        .from("personal_composio_accounts")
        .select("id,user_id,runtime_id,status")
        .eq("connected_account_id", connectedAccountId)
        .limit(1)
        .maybeSingle();
      if (error) throw storeUnavailable();
      if (!isRecord(data)) return null;
      return {
        id: String(data.id),
        userId: String(data.user_id),
        runtimeId: String(data.runtime_id),
        status: String(data.status),
      };
    },
  };
}

// ---- Delivery rail (the existing personal-trigger rail; see header) -------

export interface PersonalTriggerRail {
  /**
   * Provisions the companion `personal_triggers` definition + the standard
   * `trigger_create` op so the owner's container gets a webhook subscription
   * the fire relay can replay into.
   */
  provisionAutomation(input: {
    userId: string;
    organizationId: string;
    name: string;
    instruction: string;
  }): Promise<{ railTriggerId: string }>;
  /** Best-effort container unsubscribe + companion definition delete. */
  removeAutomation(input: {
    railTriggerId: string;
    railTriggerName: string;
    userId: string;
    organizationId: string;
  }): Promise<void>;
  /** Enqueues one minimized event to the owning runtime, and nowhere else. */
  enqueueEvent(input: {
    railTriggerId: string;
    runtimeId: string;
    payload: Record<string, unknown>;
  }): Promise<void>;
}

/**
 * Production rail over the service-role Supabase client — the join point onto
 * the existing personal trigger delivery mechanism (see the header comment):
 * `personal_triggers` + `personal_runtime_ops` for provisioning,
 * `personal_trigger_fires` for delivery. The BEFORE INSERT definer trigger on
 * personal_triggers resolves the owner's ready Personal Runtime server-side
 * (and rejects when none exists); the fires insert carries the runtime_id the
 * webhook handler resolved from the OWNER'S rows, so the host worker can only
 * ever replay the event into that owner's container.
 */
export function createSupabaseTriggerRail(supabase: SupabaseClient): PersonalTriggerRail {
  return {
    async provisionAutomation(input) {
      // The companion's ingress secret is random and immediately discarded:
      // only its sha256 lands in the row, so the public /api/hooks/t/{id}
      // ingress can never authenticate for a Composio companion.
      const discardedSecretHash = createHash("sha256")
        .update(randomBytes(32))
        .digest("hex");
      const { data, error } = await supabase
        .from("personal_triggers")
        .insert({
          organization_id: input.organizationId,
          user_id: input.userId,
          name: input.name,
          events: "",
          instruction: input.instruction,
          secret_hash: discardedSecretHash,
        })
        .select("id")
        .single();
      if (error || !isRecord(data)) {
        if (error?.message?.includes("not ready")) {
          throw new ConnectFlowError("Your Personal Saad is not ready yet.", 409);
        }
        if (error?.code === "23505") {
          throw new ConnectFlowError("That automation already exists — try again.", 409);
        }
        throw new ConnectFlowError("The automation could not be provisioned.", 502);
      }
      const railTriggerId = String(data.id);
      const { error: opError } = await supabase.from("personal_runtime_ops").insert({
        organization_id: input.organizationId,
        user_id: input.userId,
        op_kind: "trigger_create",
        platform: "webhook",
        request: {
          trigger_id: railTriggerId,
          name: input.name,
          events: "",
          instruction: input.instruction,
        },
      });
      if (opError) {
        // Roll the definition back rather than leaving a companion that will
        // never be provisioned (same recovery as the existing trigger route).
        await supabase.from("personal_triggers").delete().eq("id", railTriggerId);
        if (opError.code === "23505") {
          throw new ConnectFlowError(
            "Another automation change is already in progress — give it a few seconds.",
            409,
          );
        }
        throw new ConnectFlowError("The automation could not be provisioned.", 502);
      }
      return { railTriggerId };
    },

    async removeAutomation(input) {
      if (RAIL_NAME_PATTERN.test(input.railTriggerName)) {
        // Best effort: racing another in-flight op leaves an orphaned
        // in-container subscription, which is unreachable (loopback-only)
        // and harmless — same policy as the existing trigger DELETE route.
        await supabase.from("personal_runtime_ops").insert({
          organization_id: input.organizationId,
          user_id: input.userId,
          op_kind: "trigger_remove",
          platform: "webhook",
          request: { name: input.railTriggerName },
        });
      }
      await supabase
        .from("personal_triggers")
        .delete()
        .eq("id", input.railTriggerId)
        .eq("user_id", input.userId);
    },

    async enqueueEvent(input) {
      const { error } = await supabase.from("personal_trigger_fires").insert({
        trigger_id: input.railTriggerId,
        runtime_id: input.runtimeId,
        payload: input.payload,
      });
      if (error) {
        throw new ConnectFlowError("Event delivery failed.", 502);
      }
    },
  };
}

/** Companion personal_triggers name: `composio-<recipe>-<suffix>` (≤48). */
export function companionTriggerName(recipeKey: string, suffix: string): string {
  const cleanSuffix = suffix.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8) || "0";
  const budget = 48 - ("composio-".length + 1 + cleanSuffix.length);
  const keyPart = recipeKey.slice(0, budget).replace(/-+$/, "");
  return `composio-${keyPart}-${cleanSuffix}`;
}

// ---- Handler wiring -------------------------------------------------------

export interface TriggersIdentity {
  userId: string;
  organizationId: string;
}

/** Minimal ownership-verifying client surface the handlers need. */
export type TriggerComposioClient = Pick<
  PersonalComposioClient,
  "createTrigger" | "deleteTrigger" | "listTriggers"
>;

export interface TriggerHandlerDeps {
  /** requireDashboardIdentity() in production; throws objects with `status`. */
  requireIdentity(): Promise<TriggersIdentity>;
  getConfig(): PersonalComposioConfig;
  /** resolvePersonalRuntimeId for the authenticated caller. */
  resolveRuntimeId(): Promise<string | null>;
  createClient(config: EnabledComposioConfig): TriggerComposioClient;
  createAccountStore(): PersonalComposioAccountStore;
  createTriggerStore(): PersonalComposioTriggerStore;
  createRail(): PersonalTriggerRail;
  /** Test overrides. */
  recipes?: readonly TriggerRecipe[];
  catalog?: readonly ToolPolicyEntry[];
  now?(): number;
  nonce?(): string;
}

export interface TriggerJsonResult {
  status: number;
  /** null renders as an empty response body (204). */
  body: Record<string, unknown> | null;
}

function json(status: number, body: Record<string, unknown> | null): TriggerJsonResult {
  return { status, body };
}

function hasNumericStatus(error: unknown): error is Error & { status: number } {
  return (
    error instanceof Error && typeof (error as { status?: unknown }).status === "number"
  );
}

function toErrorResult(error: unknown): TriggerJsonResult {
  if (error instanceof ConnectFlowError) {
    return json(error.status, { error: error.message });
  }
  if (error instanceof ComposioOwnershipError || error instanceof ComposioSharedAccountError) {
    // Never confirm a foreign resource's existence.
    return json(404, { error: "Unknown automation." });
  }
  if (error instanceof ComposioApiError || error instanceof ComposioTimeoutError) {
    return json(502, { error: "The automation service is unreachable right now." });
  }
  if (hasNumericStatus(error)) {
    return json(error.status, { error: error.message });
  }
  return json(502, { error: "Automations are unavailable right now." });
}

function requireEnabledConfig(deps: {
  getConfig(): PersonalComposioConfig;
}): EnabledComposioConfig {
  const config = deps.getConfig();
  if (!config.enabled) {
    throw new ConnectFlowError("Not found.", 404);
  }
  return config;
}

function recipesOf(deps: { recipes?: readonly TriggerRecipe[] }): readonly TriggerRecipe[] {
  return deps.recipes ?? TRIGGER_RECIPES;
}

function configString(config: Record<string, unknown>, key: string): string | null {
  const value = config[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function recipeView(recipe: TriggerRecipe): Record<string, unknown> {
  return {
    key: recipe.key,
    toolkit: recipe.toolkit,
    triggerSlug: recipe.triggerSlug,
    name: recipe.name,
    description: recipe.description,
    fields: [...recipe.fields],
    requiresAccount: true,
    /** Config keys the UI must collect before the recipe can be enabled. */
    requiredConfigKeys: [...(recipe.requiredConfigKeys ?? [])],
  };
}

function triggerView(
  row: PersonalComposioTriggerRecord,
  accountLabelById: ReadonlyMap<string, string | null>,
): Record<string, unknown> {
  // The browser sees the LOCAL account row id only — the Composio
  // connected_account_id stays server-side (same rule as accountView).
  const localAccountId = configString(row.config, CONFIG_LOCAL_ACCOUNT_ID);
  return {
    id: row.id,
    recipeKey: configString(row.config, CONFIG_RECIPE_KEY),
    toolkit: row.toolkitSlug,
    accountId: localAccountId,
    accountLabel: localAccountId !== null ? (accountLabelById.get(localAccountId) ?? null) : null,
    enabled: row.enabled,
    createdAt: row.createdAt,
    lastEventAt: row.lastEventAt,
  };
}

async function accountLabels(
  store: PersonalComposioAccountStore,
  userId: string,
): Promise<Map<string, string | null>> {
  const labels = new Map<string, string | null>();
  for (const account of await store.listOwnedAccounts(userId)) {
    labels.set(account.id, account.accountLabel);
  }
  return labels;
}

/** Minimizes user-supplied config: recipe-known keys, primitive values only. */
function minimizeTriggerConfig(
  recipe: TriggerRecipe,
  raw: unknown,
): Record<string, unknown> {
  const settings: Record<string, unknown> = { ...recipe.defaultConfig };
  if (raw !== undefined && raw !== null) {
    if (!isRecord(raw)) {
      throw new ConnectFlowError("Trigger config must be a JSON object.", 422);
    }
    const allowed = new Set(Object.keys(recipe.defaultConfig));
    for (const [key, value] of Object.entries(raw)) {
      if (!allowed.has(key)) {
        throw new ConnectFlowError(`Unsupported trigger config key "${key}".`, 422);
      }
      if (isRecord(value) || Array.isArray(value)) {
        throw new ConnectFlowError("Trigger config values must be primitives.", 422);
      }
      settings[key] = value;
    }
  }
  // Verified 2026-08-26: Composio's trigger config schemas mark some keys
  // required (owner/repo for the GitHub webhook triggers) — refuse locally
  // with a clear 422 instead of letting the upstream upsert fail opaquely.
  for (const key of recipe.requiredConfigKeys ?? []) {
    const value = settings[key];
    if (typeof value !== "string" || value.trim().length === 0) {
      throw new ConnectFlowError(`This automation needs a "${key}" setting.`, 422);
    }
    settings[key] = value.trim();
  }
  if (canonicalBytes(settings) > MAX_TRIGGER_CONFIG_BYTES) {
    throw new ConnectFlowError("Trigger config is too large.", 422);
  }
  return settings;
}

async function requireOwnedAccountRow(
  store: PersonalComposioAccountStore,
  identity: TriggersIdentity,
  accountId: unknown,
): Promise<PersonalComposioAccountRecord> {
  if (typeof accountId !== "string" || !UUID_PATTERN.test(accountId)) {
    throw new ConnectFlowError("Unknown account.", 404);
  }
  const row = await store.getOwnedAccount(accountId, identity.userId);
  if (row === null) {
    throw new ConnectFlowError("Unknown account.", 404);
  }
  return row;
}

async function requireOwnedTriggerRow(
  store: PersonalComposioTriggerStore,
  identity: TriggersIdentity,
  triggerId: string,
): Promise<PersonalComposioTriggerRecord> {
  if (!UUID_PATTERN.test(triggerId)) {
    throw new ConnectFlowError("Unknown automation.", 404);
  }
  const row = await store.getOwnedTrigger(triggerId, identity.userId);
  if (row === null) {
    throw new ConnectFlowError("Unknown automation.", 404);
  }
  return row;
}

// ---- GET /api/personal/composio/triggers ---------------------------------

export async function handleTriggersList(deps: TriggerHandlerDeps): Promise<TriggerJsonResult> {
  try {
    const identity = await deps.requireIdentity();
    requireEnabledConfig(deps);
    const triggerStore = deps.createTriggerStore();
    const accountStore = deps.createAccountStore();
    const [rows, labels] = await Promise.all([
      triggerStore.listOwnedTriggers(identity.userId),
      accountLabels(accountStore, identity.userId),
    ]);
    return json(200, {
      recipes: recipesOf(deps).map(recipeView),
      triggers: rows.map((row) => triggerView(row, labels)),
    });
  } catch (error) {
    return toErrorResult(error);
  }
}

// ---- POST /api/personal/composio/triggers --------------------------------

export async function handleTriggerCreate(
  deps: TriggerHandlerDeps,
  rawBody: unknown,
): Promise<TriggerJsonResult> {
  try {
    const identity = await deps.requireIdentity();
    const config = requireEnabledConfig(deps);
    if (!isRecord(rawBody)) {
      throw new ConnectFlowError("Request body must be a JSON object.", 400);
    }

    // 1. LOCAL account row by (accountId, user_id) — 404 with no Composio
    //    call on unknown/foreign ids (never leak existence).
    const accountStore = deps.createAccountStore();
    const account = await requireOwnedAccountRow(accountStore, identity, rawBody.accountId);

    // 2. Recipe check (deny by default: unknown key is 422).
    const recipeKey = typeof rawBody.recipeKey === "string" ? rawBody.recipeKey : "";
    const recipe = recipesOf(deps).find((entry) => entry.key === recipeKey);
    if (recipe === undefined) {
      throw new ConnectFlowError("Unknown automation recipe.", 422);
    }
    if (recipe.toolkit !== account.toolkitSlug) {
      throw new ConnectFlowError("That recipe does not match this account's app.", 422);
    }
    if (account.status !== "active") {
      throw new ConnectFlowError("That account is not connected.", 409);
    }

    const settings = minimizeTriggerConfig(recipe, rawBody.config);

    // 3. Duplicate before any remote work. (user, account, recipe slug) is
    //    also a DB unique constraint; checking first avoids touching the
    //    shared Composio trigger instance on a re-submit.
    const triggerStore = deps.createTriggerStore();
    const existing = await triggerStore.findBySlugAndAccount(
      recipe.triggerSlug,
      account.connectedAccountId,
    );
    if (existing !== null && existing.userId === identity.userId) {
      throw duplicateTrigger();
    }

    const runtimeId = await deps.resolveRuntimeId();
    if (runtimeId === null) {
      throw new ConnectFlowError("Your Personal Saad is not ready yet.", 409);
    }

    // 4. Composio trigger upsert — the client layer re-verifies that the
    //    connected account belongs to the derived Composio user before any
    //    trigger_instances call (defense in depth).
    const composioUserId = derivePersonalComposioUserId(config.idSalt, identity.userId);
    const client = deps.createClient(config);
    const { triggerId: composioTriggerId } = await client.createTrigger({
      userId: composioUserId,
      triggerSlug: recipe.triggerSlug,
      connectedAccountId: account.connectedAccountId,
      triggerConfig: settings,
    });

    // 5. Provision the delivery rail companion (see header join-point note).
    const suffix = deps.nonce?.() ?? randomBytes(4).toString("hex");
    const railName = companionTriggerName(recipe.key, suffix);
    const rail = deps.createRail();
    const { railTriggerId } = await rail.provisionAutomation({
      userId: identity.userId,
      organizationId: identity.organizationId,
      name: railName,
      instruction:
        `Composio automation "${recipe.name}" fired. ${recipe.description} ` +
        "Read the minimized JSON event payload and act on it for the owner.",
    });

    // 6. Persist the control-plane row. On a create/create race the unique
    //    constraint wins here: clean up the companion but leave the Composio
    //    trigger instance alone — the upsert means it is shared with the row
    //    that won the race.
    let row: PersonalComposioTriggerRecord;
    try {
      row = await triggerStore.insertTrigger({
        userId: identity.userId,
        runtimeId,
        connectedAccountId: account.connectedAccountId,
        toolkitSlug: account.toolkitSlug,
        triggerSlug: recipe.triggerSlug,
        enabled: true,
        composioTriggerId: composioTriggerId,
        config: {
          [CONFIG_RECIPE_KEY]: recipe.key,
          [CONFIG_LOCAL_ACCOUNT_ID]: account.id,
          [CONFIG_COMPOSIO_TRIGGER_ID]: composioTriggerId,
          [CONFIG_RAIL_TRIGGER_ID]: railTriggerId,
          [CONFIG_RAIL_TRIGGER_NAME]: railName,
          [CONFIG_SETTINGS]: settings,
        },
      });
    } catch (insertError) {
      try {
        await rail.removeAutomation({
          railTriggerId,
          railTriggerName: railName,
          userId: identity.userId,
          organizationId: identity.organizationId,
        });
      } catch {
        // Best effort — the companion is inert without a fires producer.
      }
      throw insertError;
    }

    const labels = new Map<string, string | null>([[account.id, account.accountLabel]]);
    return json(201, { trigger: triggerView(row, labels) });
  } catch (error) {
    return toErrorResult(error);
  }
}

// ---- PATCH /api/personal/composio/triggers/[triggerId] --------------------

export async function handleTriggerPatch(
  deps: TriggerHandlerDeps,
  triggerId: string,
  rawBody: unknown,
): Promise<TriggerJsonResult> {
  try {
    const identity = await deps.requireIdentity();
    requireEnabledConfig(deps);
    if (!isRecord(rawBody) || typeof rawBody.enabled !== "boolean") {
      throw new ConnectFlowError("Request body must be {\"enabled\": boolean}.", 400);
    }
    const triggerStore = deps.createTriggerStore();
    const row = await requireOwnedTriggerRow(triggerStore, identity, triggerId);
    // Enable/disable is local-only: the webhook handler drops events for
    // disabled rows, so no Composio round-trip is needed to stop delivery.
    await triggerStore.updateOwnedTrigger(row.id, identity.userId, {
      enabled: rawBody.enabled,
    });
    const accountStore = deps.createAccountStore();
    const labels = await accountLabels(accountStore, identity.userId);
    return json(200, {
      trigger: triggerView({ ...row, enabled: rawBody.enabled }, labels),
    });
  } catch (error) {
    return toErrorResult(error);
  }
}

// ---- DELETE /api/personal/composio/triggers/[triggerId] -------------------

export async function handleTriggerDelete(
  deps: TriggerHandlerDeps,
  triggerId: string,
): Promise<TriggerJsonResult> {
  try {
    const identity = await deps.requireIdentity();
    const config = requireEnabledConfig(deps);
    const triggerStore = deps.createTriggerStore();
    const row = await requireOwnedTriggerRow(triggerStore, identity, triggerId);

    // Remote first, then local: delete the Composio trigger instance, but
    // ONLY after confirming it appears in the derived user's own instance
    // list — deleteTrigger is not user-scoped upstream, so this listing is
    // the ownership verification.
    const composioTriggerId = configString(row.config, CONFIG_COMPOSIO_TRIGGER_ID);
    if (composioTriggerId !== null) {
      const composioUserId = derivePersonalComposioUserId(config.idSalt, identity.userId);
      const client = deps.createClient(config);
      const owned = await client.listTriggers(composioUserId);
      if (owned.some((instance) => instance.id === composioTriggerId)) {
        await client.deleteTrigger(composioTriggerId);
      }
    }

    // Tear down the rail companion (best effort), then the local row.
    const railTriggerId = configString(row.config, CONFIG_RAIL_TRIGGER_ID);
    if (railTriggerId !== null) {
      try {
        await deps.createRail().removeAutomation({
          railTriggerId,
          railTriggerName: configString(row.config, CONFIG_RAIL_TRIGGER_NAME) ?? "",
          userId: identity.userId,
          organizationId: identity.organizationId,
        });
      } catch {
        // An orphaned companion is inert; the local delete must proceed.
      }
    }
    await triggerStore.deleteOwnedTrigger(row.id, identity.userId);
    return json(204, null);
  } catch (error) {
    return toErrorResult(error);
  }
}

// ---- POST /api/webhooks/composio -----------------------------------------

export interface WebhookAuditEvent {
  outcome: "delivered" | "dropped" | "refused";
  reason: string;
  /** IDs only — never payload fragments (security invariant 11). */
  triggerRowId?: string;
  eventId?: string;
}

export interface WebhookHandlerDeps {
  getConfig(): PersonalComposioConfig;
  /** COMPOSIO_WEBHOOK_SECRET; null means the route is not configured. */
  webhookSecret: string | null;
  /** Opt-in to the untimed body-only signature fallback (testing only). */
  allowUntimedFallback?: boolean;
  createTriggerStore(): PersonalComposioTriggerStore;
  createRail(): PersonalTriggerRail;
  replayGuard: ReplayGuard;
  rateLimiter: TriggerRateLimiter;
  audit?(event: WebhookAuditEvent): void;
  recipes?: readonly TriggerRecipe[];
  now?(): number;
}

interface WebhookClaims {
  eventId: string;
  triggerId: string | null;
  triggerSlug: string | null;
  connectedAccountId: string | null;
  payload: Record<string, unknown>;
}

/**
 * Extracts the event id, trigger metadata CLAIMS, and the provider payload
 * from a verified webhook body.
 * Verified 2026-08-26 against Composio's webhook docs (V3 envelope, the
 * current default): top-level `id` ("msg_…"), `type`
 * ("composio.trigger.message"), `metadata` { trigger_slug, trigger_id,
 * connected_account_id, user_id, auth_config_id, log_id }, `data` (the
 * trigger-specific payload — the flat normalized schema from
 * GET /triggers_types/{slug}), and `timestamp`. The older variants (metadata
 * inside `data`, payload under `payload`, camelCase) remain accepted for
 * tolerance. Everything extracted here is treated as an unverified claim —
 * the local row lookup is the authority.
 */
function parseWebhookBody(rawBody: string, headerEventId: string | null): WebhookClaims | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const data = isRecord(parsed.data) ? parsed.data : null;
  const metadata = isRecord(parsed.metadata)
    ? parsed.metadata
    : data !== null && isRecord(data.metadata)
      ? data.metadata
      : {};
  const eventId =
    readString(parsed, "id", "event_id", "eventId") ??
    headerEventId ??
    // Last resort: a digest of the body still gives replay protection a key.
    `sha256:${createHash("sha256").update(rawBody, "utf8").digest("hex")}`;
  const payloadSource =
    (isRecord(parsed.payload) ? parsed.payload : null) ??
    (data !== null && isRecord(data.payload) ? data.payload : null) ??
    data ??
    parsed;
  return {
    eventId,
    triggerId:
      readString(metadata, "trigger_id", "triggerId", "id") ??
      readString(parsed, "trigger_id", "triggerId"),
    triggerSlug:
      readString(metadata, "trigger_slug", "triggerSlug") ??
      readString(parsed, "trigger_slug", "triggerSlug", "type"),
    connectedAccountId:
      readString(metadata, "connected_account_id", "connectedAccountId") ??
      readString(parsed, "connected_account_id", "connectedAccountId"),
    payload: payloadSource,
  };
}

/**
 * Composio project webhook handler. Order is deliberate: raw-body signature
 * verification (401 on failure) happens before ANY parsing; after that every
 * outcome is a uniform bare 202 — accepted-and-dropped events are logged via
 * `audit` with ids only, and no error detail, ownership hint, or payload byte
 * is ever echoed to the caller.
 */
export async function handleComposioWebhook(
  deps: WebhookHandlerDeps,
  rawBody: string,
  headers: Record<string, string | undefined>,
): Promise<TriggerJsonResult> {
  const now = deps.now?.() ?? Date.now();
  const audit = deps.audit ?? (() => {});
  const accepted = () => json(202, { status: "accepted" });
  const drop = (reason: string, triggerRowId?: string, eventId?: string): TriggerJsonResult => {
    audit({
      outcome: "dropped",
      reason,
      ...(triggerRowId !== undefined ? { triggerRowId } : {}),
      ...(eventId !== undefined ? { eventId } : {}),
    });
    return accepted();
  };

  try {
    const config = deps.getConfig();
    if (!config.enabled) {
      return json(404, { error: "Not found." });
    }
    if (deps.webhookSecret === null || deps.webhookSecret.length === 0) {
      audit({ outcome: "refused", reason: "webhook_secret_missing" });
      return json(503, { error: "Webhooks are not configured." });
    }
    if (Buffer.byteLength(rawBody, "utf8") > MAX_WEBHOOK_BODY_BYTES) {
      audit({ outcome: "refused", reason: "payload_too_large" });
      return json(413, { error: "Payload too large." });
    }

    const verification = verifyWebhookSignature(
      rawBody,
      headers,
      deps.webhookSecret,
      now,
      deps.allowUntimedFallback ?? false,
    );
    if (!verification.ok) {
      audit({ outcome: "refused", reason: verification.reason });
      return json(401, { error: "Unauthorized." });
    }

    const claims = parseWebhookBody(rawBody, verification.headerEventId);
    if (claims === null) {
      return drop("malformed_body");
    }

    // Replay protection layer 1: in-process LRU keyed by event id.
    if (deps.replayGuard.check(claims.eventId, now)) {
      return drop("replayed_event", undefined, claims.eventId);
    }

    // Resolve the LOCAL row — the authority. The metadata values are claims;
    // an event that names nothing resolvable is dropped without detail.
    const store = deps.createTriggerStore();
    let row: PersonalComposioTriggerRecord | null = null;
    if (claims.triggerId !== null) {
      row = await store.findByComposioTriggerId(claims.triggerId);
    }
    if (row === null && claims.triggerSlug !== null && claims.connectedAccountId !== null) {
      row = await store.findBySlugAndAccount(claims.triggerSlug, claims.connectedAccountId);
    }
    if (row === null) {
      return drop("unknown_trigger", undefined, claims.eventId);
    }
    const trigger = row;

    // Cross-check every claim against the row. A forged combination (say,
    // user A's trigger id with user B's connected account) dies here before
    // anything is enqueued.
    if (
      claims.connectedAccountId !== null &&
      claims.connectedAccountId !== trigger.connectedAccountId
    ) {
      return drop("claim_mismatch", trigger.id, claims.eventId);
    }
    if (claims.triggerSlug !== null && claims.triggerSlug !== trigger.triggerSlug) {
      return drop("claim_mismatch", trigger.id, claims.eventId);
    }

    // The account row is the ownership authority: it must still exist, be
    // active, and belong to the same user as the trigger row.
    const account = await store.getAccountByConnectedAccountId(trigger.connectedAccountId);
    if (account === null || account.userId !== trigger.userId || account.status !== "active") {
      return drop("account_unavailable", trigger.id, claims.eventId);
    }

    if (!trigger.enabled) {
      return drop("trigger_disabled", trigger.id, claims.eventId);
    }

    const recipe = recipesOf(deps).find(
      (entry) => entry.key === configString(trigger.config, CONFIG_RECIPE_KEY),
    );
    if (recipe === undefined || recipe.triggerSlug !== trigger.triggerSlug) {
      return drop("unknown_recipe", trigger.id, claims.eventId);
    }

    // Replay protection layer 2: row-level dedupe surviving process restarts.
    if (configString(trigger.config, CONFIG_LAST_EVENT_ID) === claims.eventId) {
      return drop("duplicate_event", trigger.id, claims.eventId);
    }

    const recordFailure = async () => {
      try {
        await store.updateOwnedTrigger(trigger.id, trigger.userId, {
          failure_count: trigger.failureCount + 1,
        });
      } catch {
        // Failure accounting must never turn a drop into a 5xx.
      }
    };

    if (!deps.rateLimiter.allow(trigger.id, now)) {
      await recordFailure();
      return drop("rate_limited", trigger.id, claims.eventId);
    }

    const minimized = minimizeEventPayload(claims.payload, recipe.fields);
    if (minimized === null) {
      await recordFailure();
      return drop("payload_dropped", trigger.id, claims.eventId);
    }

    const railTriggerId = configString(trigger.config, CONFIG_RAIL_TRIGGER_ID);
    if (railTriggerId === null) {
      await recordFailure();
      return drop("rail_unprovisioned", trigger.id, claims.eventId);
    }

    // Enqueue ONLY to the owner's runtime: runtime_id comes from the trigger
    // row (created server-side at opt-in), never from the event.
    try {
      await deps.createRail().enqueueEvent({
        railTriggerId,
        runtimeId: trigger.runtimeId,
        payload: {
          source: "composio",
          recipe: recipe.key,
          event_id: claims.eventId,
          event: minimized,
        },
      });
    } catch {
      await recordFailure();
      return drop("enqueue_failed", trigger.id, claims.eventId);
    }

    await store.updateOwnedTrigger(trigger.id, trigger.userId, {
      last_event_at: new Date(now).toISOString(),
      config: { ...trigger.config, [CONFIG_LAST_EVENT_ID]: claims.eventId },
    });
    audit({
      outcome: "delivered",
      reason: "ok",
      triggerRowId: trigger.id,
      eventId: claims.eventId,
    });
    return accepted();
  } catch {
    // Store/rail outages must not leak stack detail to an unauthenticated
    // caller; Composio will retry against a 5xx.
    audit({ outcome: "refused", reason: "internal_error" });
    return json(502, { error: "Webhook processing failed." });
  }
}

// Fail fast at import time: a malformed recipe registry must never serve.
validateRecipes(TRIGGER_RECIPES);
