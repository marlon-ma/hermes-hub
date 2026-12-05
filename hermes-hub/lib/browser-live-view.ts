import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const BROWSER_VIEW_ACTIVE_STATES = ["running", "paused", "takeover"];
export type BrowserViewSubject = { sid: string; uid: string; org: string };
export type BrowserViewSession = {
  owner_user_id: string;
  organization_id: string;
  provider: "steel";
  provider_session_id: string;
  status: string;
  desired_state?: unknown;
  expires_at: string;
};
type Ticket = BrowserViewSubject & { v: 1; iat: number; exp: number; nonce: string };

export function browserViewSubject(value: unknown): BrowserViewSubject | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  return [row.sid, row.uid, row.org].every((part) => typeof part === "string" && UUID.test(part))
    ? row as BrowserViewSubject : null;
}

export function browserViewCanControl(row: { status?: unknown; desired_state?: unknown }): boolean {
  return row.status === "takeover" && row.desired_state === "takeover";
}

export function browserViewAccessAllowed(
  value: unknown, identity: { userId: string; organizationId: string }, now = Date.now(),
): value is BrowserViewSession {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return row.owner_user_id === identity.userId && row.organization_id === identity.organizationId &&
    row.provider === "steel" && typeof row.provider_session_id === "string" && UUID.test(row.provider_session_id) &&
    typeof row.status === "string" && BROWSER_VIEW_ACTIVE_STATES.includes(row.status) &&
    typeof row.expires_at === "string" && Date.parse(row.expires_at) > now;
}

function sign(payload: string, secret: string): string {
  if (secret.length < 32) throw new Error("Browser live view signing is not configured.");
  return createHmac("sha256", secret).update(`hermes-browser-view-v1:${payload}`).digest("base64url");
}

export function mintBrowserViewTicket(
  input: { sessionId: string; userId: string; organizationId: string }, secret: string, now = Date.now(),
): string {
  const subject = { sid: input.sessionId, uid: input.userId, org: input.organizationId };
  if (!browserViewSubject(subject)) throw new Error("Invalid browser live view subject.");
  const seconds = Math.floor(now / 1000);
  const payload = Buffer.from(JSON.stringify({ ...subject, v: 1, iat: seconds, exp: seconds + 60, nonce: randomUUID() })).toString("base64url");
  return `${payload}.${sign(payload, secret)}`;
}

export function verifyBrowserViewTicket(token: string, secret: string, now = Date.now()): Ticket | null {
  if (token.length > 2_000 || secret.length < 32) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const expected = Buffer.from(sign(parts[0], secret));
  const given = Buffer.from(parts[1]);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as Ticket;
    const seconds = Math.floor(now / 1000);
    return browserViewSubject(payload) && payload.v === 1 && UUID.test(payload.nonce) &&
      Number.isSafeInteger(payload.iat) && Number.isSafeInteger(payload.exp) &&
      payload.iat <= seconds + 5 && payload.exp > seconds && payload.exp - payload.iat === 60
      ? payload : null;
  } catch { return null; }
}
