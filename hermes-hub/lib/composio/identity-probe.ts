// Ask a freshly connected app who it just connected as.
//
// Composio's connected-account payload carries no provider identity at the top
// level — verified 2026-08-26 against live GitHub accounts, and the identity
// material it does hold lives inside `data`/`state` alongside token material,
// which this codebase never reads. The result was a Connectors page that could
// say "Gmail connected" but not *which* mailbox, and a Saad that did not know
// either. Asking the provider through its own "about me" read closes that.
//
// Three rules make this safe to run right after a connect:
//
//   1. Read-only by construction. Every tool below is an about-me read, and
//      identity-probe.test.ts asserts each one evaluates to `read` under the
//      same policy the broker enforces — a write can never be added here by
//      editing this map alone.
//   2. Never load-bearing. A failure, timeout, or unrecognized payload leaves
//      the hint null and the connection succeeds regardless. A connected app
//      the owner cannot name is worse UX; a connect that fails because a
//      cosmetic probe failed is worse than that.
//   3. Nothing is stored raw. The caller masks through maskProviderHint, so
//      what lands in Postgres is `u•••@example.com`, never the full local part.

import type { PersonalComposioClient } from "./client.ts";

/**
 * The about-me read for each toolkit we can name an account for. Every slug was
 * resolved and dry-run against the live Composio catalog on 2026-08-27 rather
 * than guessed, and each takes no arguments. A toolkit absent from this map
 * simply gets no hint — the page falls back to "<App> account", which is what
 * every toolkit showed before this existed.
 *
 * Slack uses users.identity rather than the more obvious auth.test: the policy
 * layer classifies by verb, and `SLACK_TEST_AUTH` reads as a write ("TEST" is
 * not a read verb), so it would have been refused as approval-class. The
 * read-only assertion in identity-probe.test.ts is what caught that.
 */
export const IDENTITY_TOOLS: Readonly<Record<string, string>> = {
  github: "GITHUB_GET_THE_AUTHENTICATED_USER",
  gmail: "GMAIL_GET_PROFILE",
  googledrive: "GOOGLEDRIVE_GET_ABOUT",
  linear: "LINEAR_GET_CURRENT_USER",
  linkedin: "LINKEDIN_GET_MY_INFO",
  notion: "NOTION_GET_ABOUT_ME",
  slack: "SLACK_RETRIEVE_A_USER_S_IDENTITY_DETAILS",
};

/**
 * Keys that name the authenticated user, most specific first. An allowlist
 * rather than "first string that looks like an email": these payloads also
 * carry organization owners, workspace admins, and message authors, and
 * showing someone else's address as "your account" would be a lie the owner
 * has no way to check.
 */
const IDENTITY_KEYS = [
  "emailAddress",
  "email_address",
  "email",
  "login",
  "username",
  "user_name",
  "user",
  "displayName",
  "display_name",
  "name",
] as const;

// Composio wraps provider responses inconsistently (`data`, `data.data`,
// `data.response_data`), and providers nest differently again (Drive's
// about.get puts the address under `user`). Rather than pin one path per
// toolkit against payloads we cannot all observe, walk the object — bounded so
// a hostile or merely enormous response cannot spin the request.
const MAX_DEPTH = 6;
const MAX_NODES = 500;
const MAX_HINT_LENGTH = 320;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function usableString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_HINT_LENGTH) return null;
  return trimmed;
}

function looksLikeEmail(value: string): boolean {
  const at = value.indexOf("@");
  return at > 0 && at < value.length - 1 && !value.includes(" ");
}

/**
 * Pulls the best available identity string out of a tool response.
 *
 * Preference is by key specificity, then by shape: an email beats a handle,
 * because an owner recognizes `u•••@example.com` faster than a login they may have
 * chosen years ago. Returns the raw value; callers must mask before storing.
 */
export function extractIdentityHint(payload: unknown): string | null {
  const found = new Map<string, string>();
  let nodes = 0;

  const queue: { depth: number; value: unknown }[] = [{ depth: 0, value: payload }];
  while (queue.length > 0) {
    const { depth, value } = queue.shift()!;
    if (depth > MAX_DEPTH || nodes >= MAX_NODES) break;
    nodes += 1;
    if (Array.isArray(value)) {
      for (const item of value.slice(0, 20)) queue.push({ depth: depth + 1, value: item });
      continue;
    }
    if (!isRecord(value)) continue;
    for (const [key, child] of Object.entries(value)) {
      if (isRecord(child) || Array.isArray(child)) {
        queue.push({ depth: depth + 1, value: child });
        continue;
      }
      const text = usableString(child);
      // First hit per key wins: shallower nodes are dequeued first, so an
      // `email` at the root beats an `email` nested under a colleague.
      if (text !== null && IDENTITY_KEYS.includes(key as (typeof IDENTITY_KEYS)[number]) && !found.has(key)) {
        found.set(key, text);
      }
    }
  }

  const candidates = IDENTITY_KEYS.map((key) => found.get(key)).filter(
    (value): value is string => value !== undefined,
  );
  return candidates.find(looksLikeEmail) ?? candidates[0] ?? null;
}

export interface IdentityProbeInput {
  composioUserId: string;
  connectedAccountId: string;
  toolkitSlug: string;
}

/**
 * Best-effort: the provider's own name for the account just connected, or null.
 *
 * Never throws and never rethrows — every failure mode (no probe for this
 * toolkit, missing scope, provider outage, unparseable payload) is the same
 * outcome as before this function existed, so a connect cannot fail here.
 */
export async function probeProviderHint(
  client: Pick<PersonalComposioClient, "executeTool">,
  input: IdentityProbeInput,
): Promise<string | null> {
  const toolSlug = IDENTITY_TOOLS[input.toolkitSlug];
  if (!toolSlug) return null;
  try {
    const result = await client.executeTool({
      userId: input.composioUserId,
      toolSlug,
      connectedAccountId: input.connectedAccountId,
      arguments: {},
      timeoutMs: 10_000,
    });
    if (!result.successful) return null;
    return extractIdentityHint(result.data);
  } catch {
    return null;
  }
}
