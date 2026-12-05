import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Slack v0 request signature check: constant-time compare over the raw body,
 * 5-minute replay window. Shared by the interactions webhook; the events
 * webhook still carries its own inline copy (owned by a concurrent change) —
 * fold it into this module the next time that file is open anyway.
 */
export function authenticSlackRequest(
  headers: { get(name: string): string | null },
  rawBody: string,
  signingSecret: string,
): boolean {
  const timestamp = headers.get("x-slack-request-timestamp");
  const signature = headers.get("x-slack-signature");
  if (!timestamp || !signature || !/^v0=[a-f0-9]{64}$/.test(signature)) return false;
  const timestampNumber = Number(timestamp);
  if (!Number.isFinite(timestampNumber) || Math.abs(Date.now() / 1000 - timestampNumber) > 300) {
    return false;
  }
  const expected = `v0=${createHmac("sha256", signingSecret)
    .update(`v0:${timestamp}:${rawBody}`)
    .digest("hex")}`;
  return timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}
