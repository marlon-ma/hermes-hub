// Deep redaction for anything that is about to leave the personal Composio
// data path toward an audit line, a metric label, a doc example, or an error
// report (plan Task 14, SECURITY PRIME DIRECTIVE: user data must never leak
// into logs/metrics/docs). This module is pure — no I/O, no environment reads
// — so the Node test runner and every server-side caller can use it directly.
//
// What redactForAudit guarantees about its output:
// - No credential-shaped substring survives inside any string (OAuth/API
//   token shapes, JWTs, long hex/base64url runs).
// - No value survives under a sensitive key name (secret/token/password/
//   apiKey/credential/authorization/cookie/set-cookie, case- and
//   separator-insensitive, at any nesting depth — including headers objects).
// - No email body, document body, or attachment content survives: fields
//   named body/content/text/html/data longer than 256 characters collapse to
//   a `[redacted:N bytes]` marker that keeps only the size.
// - Structure and short scalar metadata (ids, counts, flags, short labels)
//   are preserved so the record stays diagnosable.
// - The serialized output never exceeds the hard ceiling (16KB by default).
// - Redaction is idempotent: redacting an already-redacted value is a no-op.

export interface RedactionOptions {
  /** Hard ceiling on the serialized output, in bytes. Default 16KB. */
  maxBytes?: number;
}

export const DEFAULT_MAX_AUDIT_BYTES = 16 * 1024;

/** Whole-value replacement for sensitive key names. */
const REDACTED = "[redacted]";
/** In-string replacement for credential-shaped substrings. */
const REDACTED_TOKEN = "[redacted:token]";

/** Content fields collapse past this many characters. */
const CONTENT_LENGTH_LIMIT = 256;

/** Nesting deeper than this is opaque — audit records never need it. */
const MAX_DEPTH = 24;

// Key names whose VALUES are dropped entirely, matched against the key with
// case and separators removed ("Set-Cookie" -> "setcookie", "api_key" ->
// "apikey"). Substring match on purpose: "github_token", "refreshToken",
// "clientSecret", "proxy-authorization" all trip it.
const SENSITIVE_KEY_FRAGMENTS = [
  "secret",
  "token",
  "password",
  "passwd",
  "apikey",
  "credential",
  "authorization",
  "cookie",
  "privatekey",
  "sessionkey",
  "bearer",
] as const;

// Keys that carry email bodies, document text, or attachment contents. Exact
// match after normalization — provider shapes covered include Gmail
// `payload.body.data`, GitHub issue `body`, Slack `text`, Notion/Drive
// `content`, HTML exports `html`, base64 attachments `data`/`attachment`.
const CONTENT_KEYS = new Set([
  "body",
  "content",
  "text",
  "html",
  "data",
  "attachment",
  "raw",
]);

// Credential shapes replaced in place inside strings. The replacement marker
// itself matches none of these (idempotency).
const TOKEN_PATTERNS: RegExp[] = [
  // GitHub tokens: ghp_ (PAT), gho_ (OAuth), plus ghu_/ghs_/ghr_ siblings.
  /\bgh[oprsu]_[A-Za-z0-9]{16,}\b/g,
  // Slack tokens: xoxb-/xoxp-/xoxa-/xoxs-/xoxr-/xoxe- families.
  /\bxox[abeprs]-[A-Za-z0-9][A-Za-z0-9-]{8,}/g,
  // Google OAuth access tokens.
  /\bya29\.[0-9A-Za-z_.-]{20,}/g,
  // Generic sk- API keys (OpenAI/Stripe/Anthropic style).
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  // AWS access key ids.
  /\bAKIA[0-9A-Z]{16}\b/g,
  // JWT-looking dot-triples.
  /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}\b/g,
  // Long hex runs (session ids, digests of secrets, ...).
  /\b[0-9a-fA-F]{32,}\b/g,
  // Long base64/base64url runs (encoded credentials and blobs).
  /[A-Za-z0-9_-]{32,}={0,2}/g,
];

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isSensitiveKey(key: string): boolean {
  const normalized = normalizeKey(key);
  return SENSITIVE_KEY_FRAGMENTS.some((fragment) => normalized.includes(fragment));
}

function isContentKey(key: string): boolean {
  return CONTENT_KEYS.has(normalizeKey(key));
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function contentMarker(value: string): string {
  return `[redacted:${byteLength(value)} bytes]`;
}

/** True for markers this module itself produced — never re-measured. */
function isRedactionMarker(value: string): boolean {
  return value === REDACTED || value === REDACTED_TOKEN || /^\[redacted:\d+ bytes\]$/.test(value);
}

function scrubString(value: string): string {
  if (isRedactionMarker(value)) return value;
  let scrubbed = value;
  for (const pattern of TOKEN_PATTERNS) {
    scrubbed = scrubbed.replace(pattern, REDACTED_TOKEN);
  }
  return scrubbed;
}

function redactValue(
  value: unknown,
  key: string | null,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (key !== null && isSensitiveKey(key)) {
    // The value under a credential-named key is dropped no matter its type.
    return REDACTED;
  }
  if (typeof value === "string") {
    if (isRedactionMarker(value)) return value;
    if (key !== null && isContentKey(key) && value.length > CONTENT_LENGTH_LIMIT) {
      return contentMarker(value);
    }
    return scrubString(value);
  }
  if (
    value === null ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "undefined"
  ) {
    return value;
  }
  if (typeof value !== "object") {
    // function / symbol / bigint — not JSON, never audit material.
    return "[unsupported]";
  }
  if (depth >= MAX_DEPTH) return "[redacted:depth]";
  if (seen.has(value)) return "[redacted:cycle]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactValue(item, null, depth + 1, seen));
    }
    const result: Record<string, unknown> = {};
    for (const [childKey, childValue] of Object.entries(value)) {
      result[childKey] = redactValue(childValue, childKey, depth + 1, seen);
    }
    return result;
  } finally {
    seen.delete(value);
  }
}

/**
 * Deep-walks any JSON value and returns a structurally similar value that is
 * safe for audit records, logs, and metrics annotations. See the module
 * header for the exact guarantees. Idempotent.
 */
export function redactForAudit(value: unknown, opts: RedactionOptions = {}): unknown {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_AUDIT_BYTES;
  const redacted = redactValue(value, null, 0, new WeakSet());
  const serialized = JSON.stringify(redacted);
  if (serialized !== undefined && byteLength(serialized) > maxBytes) {
    // Hard ceiling: past it, only the size survives.
    return `[redacted:${byteLength(serialized)} bytes]`;
  }
  return redacted;
}
