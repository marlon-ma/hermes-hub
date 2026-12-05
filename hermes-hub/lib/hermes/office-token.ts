import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Signed connect tokens for the 3D office gateway (claw3d/server/hub-office-adapter.js).
 *
 * The hub mints one per page view; the office adapter verifies it on WebSocket
 * connect with the same shared secret (OFFICE_GATEWAY_SECRET on both services)
 * and uses the embedded runtimeId to look up the upstream target in
 * HERMES_RUNTIME_TARGETS_FILE. The token never contains the runtime API key —
 * only the routing id the adapter is allowed to resolve. Verification lives in
 * the adapter as plain Node (verifyOfficeToken in hub-office-adapter.js); keep
 * the two implementations in sync.
 */

export type OfficeTokenPayload = {
  v: 1;
  /** Hub user id (auth.users.id). Scopes the adapter's per-tenant state. */
  uid: string;
  /** Organization id, for audit and state namespacing. */
  org: string;
  /** Runtime id resolved via resolveAuthorizedRuntime at mint time. */
  rt: string;
  /** Workspace mode the runtime was authorized for. */
  mode: "company" | "personal";
  /** Unix seconds. */
  exp: number;
};

const TOKEN_TTL_SECONDS = 12 * 60 * 60;

function secret(): string {
  const value = process.env.OFFICE_GATEWAY_SECRET;
  if (!value || value.length < 32) {
    throw new Error("OFFICE_GATEWAY_SECRET is not configured (need >= 32 chars).");
  }
  return value;
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function sign(payloadB64: string): string {
  return createHmac("sha256", secret()).update(payloadB64).digest("base64url");
}

export function mintOfficeToken(
  input: Omit<OfficeTokenPayload, "v" | "exp">,
  nowMs = Date.now(),
): string {
  const payload: OfficeTokenPayload = {
    v: 1,
    ...input,
    exp: Math.floor(nowMs / 1000) + TOKEN_TTL_SECONDS,
  };
  const payloadB64 = b64url(JSON.stringify(payload));
  return `${payloadB64}.${sign(payloadB64)}`;
}

/** Used by hub-side checks (e.g. the session route re-validating its own mint). */
export function verifyOfficeToken(token: string, nowMs = Date.now()): OfficeTokenPayload | null {
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const payloadB64 = token.slice(0, dot);
  const given = token.slice(dot + 1);
  const expected = sign(payloadB64);
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  let payload: OfficeTokenPayload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (payload?.v !== 1 || typeof payload.exp !== "number") return null;
  if (payload.exp * 1000 <= nowMs) return null;
  if (
    typeof payload.uid !== "string" ||
    typeof payload.org !== "string" ||
    typeof payload.rt !== "string"
  ) {
    return null;
  }
  // Mode is part of the tenant identity (the adapter namespaces state by it),
  // so an unknown value is rejected rather than coerced. Absent means company:
  // same default as the adapter, so a token minted before the claim existed
  // still verifies identically on both sides.
  const mode = (payload as { mode?: unknown }).mode;
  if (mode === undefined) {
    payload.mode = "company";
  } else if (mode !== "company" && mode !== "personal") {
    return null;
  }
  return payload;
}
