import type { NotificationKind } from "./notification-kinds.ts";
import { isNotificationKind } from "./notification-kinds.ts";

/**
 * Shared shape and pure logic for the personal notification rail, used by the
 * topbar bell (client), the /notifications page, and the /api/notifications
 * route. Runtime imports stay relative so `node --test` can execute this
 * module without the bundler's path alias.
 */

export type NotificationFeedRow = {
  id: string;
  event_kind: NotificationKind | string;
  title: string;
  body: string;
  hub_link: string | null;
  status: string;
  error_code: string | null;
  read_at: string | null;
  created_at: string;
};

/** Deep link per row: prefer what the writer stored, fall back by kind. */
export function notificationHref(
  row: Pick<NotificationFeedRow, "event_kind" | "hub_link">,
): string {
  let link = row.hub_link ?? "";
  // Same-origin absolute links (the worker stores fully-qualified URLs) are
  // reduced to their path so navigation stays in-app.
  try {
    if (link.startsWith("https://")) {
      const url = new URL(link);
      link = `${url.pathname}${url.search}`;
    }
  } catch {
    // fall through to kind defaults
  }
  if (link.startsWith("/") && !link.startsWith("//") && !/[\\\r\n\t]/.test(link)) return link;
  if (row.event_kind === "approval_pending") return "/approvals";
  if (row.event_kind === "agent_run_completed") return "/agents";
  return "/tasks";
}

export const NOTIFICATION_FEED_DEFAULT_LIMIT = 30;
export const NOTIFICATION_FEED_MAX_LIMIT = 100;
export const NOTIFICATION_FEED_MAX_OFFSET = 10_000;

export type NotificationFeedQuery = {
  limit: number;
  offset: number;
  kind: NotificationKind | null;
  unreadOnly?: true;
};

export type NotificationFeedQueryResult =
  | { ok: true; query: NotificationFeedQuery }
  | { ok: false; error: string };

function parseBoundedInt(raw: string, min: number, max: number): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const value = Number.parseInt(raw, 10);
  if (value < min || value > max) return null;
  return value;
}

/**
 * Query contract for GET /api/notifications. Absent params reproduce the
 * pre-paging behavior (first 30 rows, every kind) so the bell's plain GET is
 * untouched; anything present but malformed is a 400, not a silent default.
 */
export function parseNotificationFeedQuery(params: URLSearchParams): NotificationFeedQueryResult {
  let limit = NOTIFICATION_FEED_DEFAULT_LIMIT;
  const rawLimit = params.get("limit");
  if (rawLimit !== null) {
    const parsed = parseBoundedInt(rawLimit, 1, NOTIFICATION_FEED_MAX_LIMIT);
    if (parsed === null) {
      return { error: `limit must be an integer between 1 and ${NOTIFICATION_FEED_MAX_LIMIT}.`, ok: false };
    }
    limit = parsed;
  }

  let offset = 0;
  const rawOffset = params.get("offset");
  if (rawOffset !== null) {
    const parsed = parseBoundedInt(rawOffset, 0, NOTIFICATION_FEED_MAX_OFFSET);
    if (parsed === null) {
      return { error: `offset must be an integer between 0 and ${NOTIFICATION_FEED_MAX_OFFSET}.`, ok: false };
    }
    offset = parsed;
  }

  let kind: NotificationKind | null = null;
  const rawKind = params.get("kind");
  if (rawKind !== null) {
    if (!isNotificationKind(rawKind)) {
      return { error: "Unknown notification kind.", ok: false };
    }
    kind = rawKind;
  }

  const read = params.get("read");
  if (read !== null && read !== "all" && read !== "unread") return { error: "Unknown read filter.", ok: false };
  return { ok: true, query: { kind, limit, offset, ...(read === "unread" ? { unreadOnly: true as const } : {}) } };
}
