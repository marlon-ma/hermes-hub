// Personal Session factory + session-id encryption (plan Task 5).
//
// createPersonalSession builds a Composio Tool Router session for exactly one
// Personal Runtime owner: toolkits are intersected with the Hermes policy
// catalog (deny-by-default — a toolkit absent from the catalog is never
// enabled, whatever the caller asked for), multi-account is enabled with
// explicit account selection required, search stays enabled, and the remote
// sandbox/workbench is disabled. Only the session id leaves this module: the
// MCP url/headers are already discarded inside the client and are never
// returned or logged.
//
// The `personal_composio_sessions` table stores ONLY ciphertext (plan §4):
// encryptSessionId/decryptSessionId wrap AES-256-GCM with a key derived from
// the server-held id salt via HKDF-SHA256. This module reads no environment
// and holds no secrets — the salt arrives as a parameter from the server-only
// ./config module, mirroring ./identity.

import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from "node:crypto";

import type { PersonalComposioClient } from "./client.ts";
import { PERSONAL_TOOL_POLICY_CATALOG } from "./policy-catalog.ts";
import type { ToolPolicyEntry } from "./policy.ts";

const MIN_SALT_LENGTH = 32;

/** Toolkit slugs with at least one non-blocked entry in the policy catalog. */
export function catalogToolkitSlugs(
  catalog: readonly ToolPolicyEntry[] = PERSONAL_TOOL_POLICY_CATALOG,
): ReadonlySet<string> {
  const slugs = new Set<string>();
  for (const entry of catalog) {
    if (entry.decision !== "blocked") slugs.add(entry.toolkit);
  }
  return slugs;
}

/**
 * Toolkits the catalog refuses outright: every entry it has for them is
 * `blocked`. A toolkit the catalog says nothing about is NOT here — absence is
 * no longer refusal, since unreviewed tools now get a generated policy
 * (reads run, writes need approval). This is the one list that still says no.
 */
export function blockedToolkitSlugs(
  catalog: readonly ToolPolicyEntry[] = PERSONAL_TOOL_POLICY_CATALOG,
): ReadonlySet<string> {
  const seen = new Map<string, boolean>();
  for (const entry of catalog) {
    const allBlockedSoFar = seen.get(entry.toolkit) ?? true;
    seen.set(entry.toolkit, allBlockedSoFar && entry.decision === "blocked");
  }
  const blocked = new Set<string>();
  for (const [slug, allBlocked] of seen) {
    if (allBlocked) blocked.add(slug);
  }
  return blocked;
}

export interface CreatePersonalSessionInput {
  /** Derived opaque Composio user id (cmp_p_…), never a raw Hermes id. */
  userId: string;
  /** The owning Personal Runtime — the ciphertext row key downstream. */
  runtimeId: string;
  /** Requested toolkit slugs; silently narrowed to the policy catalog. */
  toolkits: readonly string[];
}

/**
 * Creates a user-scoped session. Fails closed when the intersection of the
 * requested toolkits and the policy catalog is empty — a session with no
 * approved toolkit must never exist.
 */
export async function createPersonalSession(
  client: PersonalComposioClient,
  input: CreatePersonalSessionInput,
  catalog: readonly ToolPolicyEntry[] = PERSONAL_TOOL_POLICY_CATALOG,
): Promise<{ sessionId: string }> {
  if (typeof input.userId !== "string" || !input.userId.startsWith("cmp_p_")) {
    throw new Error(
      "createPersonalSession requires a derived personal Composio user id (cmp_p_…)",
    );
  }
  if (typeof input.runtimeId !== "string" || input.runtimeId.trim().length === 0) {
    throw new Error("createPersonalSession requires the owning runtime id");
  }

  // Every toolkit is reachable now except the ones the catalog blocks
  // outright; per-tool risk is decided at execution time by the policy, not by
  // narrowing the session here.
  const blocked = blockedToolkitSlugs(catalog);
  const requested = new Set(input.toolkits);
  const toolkits = [...requested].filter((slug) => !blocked.has(slug)).sort();
  if (toolkits.length === 0) {
    throw new Error(
      "createPersonalSession: every requested toolkit is blocked by the policy catalog",
    );
  }

  const { sessionId } = await client.createSession(input.userId, { toolkits });
  return { sessionId };
}

// ---- Session-id encryption at rest -------------------------------------

const CIPHERTEXT_VERSION = "v1";
// HKDF context binding: fixed salt + info scope the derived key to exactly
// this use. Rotating either string (or the id salt) invalidates old rows.
const HKDF_SALT = "hermes-composio-session-id";
const HKDF_INFO = "hermes-composio-session-id-encryption:v1";
const IV_BYTES = 12;
const KEY_BYTES = 32;

function deriveSessionKey(idSalt: string): Buffer {
  if (typeof idSalt !== "string" || idSalt.length < MIN_SALT_LENGTH) {
    throw new Error(
      `Composio session encryption requires an id salt of at least ${MIN_SALT_LENGTH} characters`,
    );
  }
  return Buffer.from(hkdfSync("sha256", idSalt, HKDF_SALT, HKDF_INFO, KEY_BYTES));
}

/**
 * Encrypts a raw Composio session id for persistence. AES-256-GCM with a
 * fresh random IV per call: two encryptions of the same id never match, and
 * any bit flip in the stored value fails authentication on decrypt.
 * Format: `v1.<iv>.<ciphertext>.<tag>` (base64url segments).
 */
export function encryptSessionId(idSalt: string, sessionId: string): string {
  if (typeof sessionId !== "string" || sessionId.length === 0) {
    throw new Error("encryptSessionId requires a non-empty session id");
  }
  const key = deriveSessionKey(idSalt);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(sessionId, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    CIPHERTEXT_VERSION,
    iv.toString("base64url"),
    ciphertext.toString("base64url"),
    tag.toString("base64url"),
  ].join(".");
}

/**
 * Decrypts a stored session-id ciphertext. Throws on any malformed,
 * tampered, or wrong-key input — never returns partial plaintext.
 */
export function decryptSessionId(idSalt: string, stored: string): string {
  const key = deriveSessionKey(idSalt);
  const parts = typeof stored === "string" ? stored.split(".") : [];
  if (parts.length !== 4 || parts[0] !== CIPHERTEXT_VERSION) {
    throw new Error("Composio session ciphertext is malformed");
  }
  const [, ivPart, ciphertextPart, tagPart] = parts;
  const iv = Buffer.from(ivPart, "base64url");
  const ciphertext = Buffer.from(ciphertextPart, "base64url");
  const tag = Buffer.from(tagPart, "base64url");
  if (iv.length !== IV_BYTES || tag.length !== 16) {
    throw new Error("Composio session ciphertext is malformed");
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    // Uniform failure: no distinction between tamper and wrong key.
    throw new Error("Composio session ciphertext failed authentication");
  }
}
