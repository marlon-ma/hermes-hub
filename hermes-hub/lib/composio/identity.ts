// Derivation of the opaque Personal Composio user ID (security invariant 3 of
// the plan): `cmp_p_` + base64url(HMAC-SHA256(salt, `personal:v{n}:{auth_user_id}`)).
//
// This module is pure on purpose: it takes the salt as an argument instead of
// reading configuration itself, so it needs no `server-only` guard and the Node
// test runner can exercise it directly. The salt reaches callers only through
// `getPersonalComposioConfig()` in ./config, which IS server-only — the secret
// never leaves the server boundary via this file.
//
// Isolation properties this derivation guarantees:
// - The output is non-enumerable: without the salt, nobody can map a Hermes
//   auth user ID to its Composio identity or vice versa.
// - The output never contains the raw auth UUID (or its hex) — HMAC-SHA256 is
//   one-way and the digest is base64url-encoded.
// - Two distinct auth users can never derive the same Composio identity
//   (collision would require an HMAC-SHA256 collision).

import { createHmac } from "node:crypto";

const MIN_SALT_LENGTH = 32;

// Strict RFC 4122-shaped UUID: 8-4-4-4-12 hex groups. `auth.users.id` is a
// Postgres uuid, so this is the only accepted caller-supplied shape — anything
// else (email, slug, SQL fragment) is a programming error and throws.
const UUID_REGEX =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * Derives the opaque Composio user ID for a Personal Runtime owner.
 *
 * @param salt       The `COMPOSIO_PERSONAL_ID_SALT` secret (>= 32 chars).
 * @param authUserId The Supabase `auth.users.id` UUID of the runtime owner.
 *                   Postgres uuids are case-insensitive, so the value is
 *                   lowercased before hashing: `ABC…` and `abc…` variants of
 *                   the same uuid derive the SAME Composio identity. This
 *                   makes cross-user confusion via case-variant IDs
 *                   structurally impossible.
 * @param version    Salt-rotation version (positive integer, default 1).
 *                   Bumping it derives a completely different identity space.
 */
export function derivePersonalComposioUserId(
  salt: string,
  authUserId: string,
  version = 1,
): string {
  if (typeof salt !== "string" || salt.length < MIN_SALT_LENGTH) {
    throw new Error(
      `Composio identity salt must be at least ${MIN_SALT_LENGTH} characters`,
    );
  }
  if (typeof authUserId !== "string" || !UUID_REGEX.test(authUserId)) {
    throw new Error(
      "Composio identity derivation requires a strict auth.users UUID",
    );
  }
  if (!Number.isInteger(version) || version < 1) {
    throw new Error(
      "Composio identity version must be a positive integer",
    );
  }

  // Normalize: Postgres uuid comparison is case-insensitive, so hash the
  // canonical (lowercase) form — see the doc comment above.
  const normalizedUserId = authUserId.toLowerCase();

  const digest = createHmac("sha256", salt)
    .update(`personal:v${version}:${normalizedUserId}`)
    .digest("base64url");

  return `cmp_p_${digest}`;
}
