/**
 * Hub notification rail rows as the office gateway serves them
 * (notifications.list on the hub office adapter, OFFICE_UNIFIED=1). The
 * adapter proxies the runtime worker bridge, which reads the same
 * personal_notifications rows the hub bell shows — one feed, two surfaces.
 */

export type HubNotification = {
  id: string;
  eventKind: string;
  title: string;
  body: string;
  hubLink: string | null;
  status: string;
  errorCode: string | null;
  readAt: string | null;
  createdAt: string;
};

export type HubNotificationsFeed = {
  notifications: HubNotification[];
  unread: number;
};

/**
 * Mirror of the hub's NOTIFICATION_KIND_COPY (lib/hermes/notification-kinds.ts)
 * — change them together. Unknown kinds fall back to "Notification" so a
 * vocabulary widened hub-side never breaks the office render.
 */
export const HUB_NOTIFICATION_KIND_COPY: Record<string, string> = {
  agent_run_completed: "Agent run completed",
  agent_run_failed: "Agent run failed",
  approval_pending: "Approval waiting",
  project_shared: "Project shared with you",
  task_blocked_needs_input: "Agent needs your input",
};

export const hubNotificationKindCopy = (eventKind: string): string =>
  HUB_NOTIFICATION_KIND_COPY[eventKind] ?? "Notification";

const asString = (value: unknown): string | null =>
  typeof value === "string" && value ? value : null;

const normalizeRow = (value: unknown): HubNotification | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const id = asString(record.id);
  if (!id) return null;
  return {
    id,
    eventKind: asString(record.eventKind) ?? "notification",
    title: asString(record.title) ?? "",
    body: asString(record.body) ?? "",
    hubLink: asString(record.hubLink),
    status: asString(record.status) ?? "pending",
    errorCode: asString(record.errorCode),
    readAt: asString(record.readAt),
    createdAt: asString(record.createdAt) ?? "",
  };
};

/** notifications.list result → a feed; malformed rows are dropped, not crashed on. */
export const normalizeHubNotificationsFeed = (value: unknown): HubNotificationsFeed => {
  const record =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  const rows = Array.isArray(record?.notifications) ? record.notifications : [];
  const unread = record?.unread;
  return {
    notifications: rows
      .map(normalizeRow)
      .filter((row): row is HubNotification => row !== null),
    unread: typeof unread === "number" && Number.isFinite(unread) && unread >= 0 ? unread : 0,
  };
};

/** The mark-all-read optimistic update the hub bell applies: every row reads, zero unread. */
export const markFeedAllRead = (
  feed: HubNotificationsFeed,
  nowIso: string
): HubNotificationsFeed => ({
  notifications: feed.notifications.map((row) => ({
    ...row,
    readAt: row.readAt ?? nowIso,
  })),
  unread: 0,
});
