import "server-only";

const INTERCOM_API = "https://api.intercom.io";
const INTERCOM_VERSION = "2.14";
const BODY_TAGS = /<[^>]*>/g;
const BODY_SPACE = /\s+/g;

type IntercomAuthor = { email?: unknown; name?: unknown };
type IntercomConversation = {
  id?: unknown;
  open?: unknown;
  priority?: unknown;
  read?: unknown;
  source?: { author?: IntercomAuthor; body?: unknown; delivered_as?: unknown; subject?: unknown };
  state?: unknown;
  tags?: { tags?: Array<{ name?: unknown }> };
  title?: unknown;
  updated_at?: unknown;
  waiting_since?: unknown;
};

type IntercomConversationList = {
  conversations?: unknown;
  total_count?: unknown;
};

export type CustomerSupportCase = {
  channel: string;
  customer: string;
  id: string;
  open: boolean;
  preview: string;
  priority: "High" | "Normal";
  read: boolean;
  state: "closed" | "open" | "snoozed";
  subject: string;
  /** Intercom's own tags/labels on the conversation, when the API returns them. */
  tags?: string[];
  updatedAt: string;
  waitingSince: string | null;
};

export class IntercomSupportError extends Error {
  constructor(message: string, public readonly status = 502) {
    super(message);
    this.name = "IntercomSupportError";
  }
}

function text(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function plainText(value: unknown) {
  return text(value)
    .replace(BODY_TAGS, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(BODY_SPACE, " ")
    .trim();
}

function timestamp(value: unknown) {
  return typeof value === "number" && Number.isFinite(value)
    ? new Date(value * 1000).toISOString()
    : null;
}

function state(value: unknown): CustomerSupportCase["state"] {
  return value === "closed" || value === "snoozed" ? value : "open";
}

function mapConversation(value: unknown): CustomerSupportCase | null {
  if (!value || typeof value !== "object") return null;
  const conversation = value as IntercomConversation;
  const id = text(conversation.id);
  if (!id) return null;
  const source = conversation.source ?? {};
  const author = source.author ?? {};
  const customer = text(author.name) || text(author.email) || "Intercom customer";
  const subject = text(conversation.title) || text(source.subject) || "Customer conversation";
  const preview = plainText(source.body).slice(0, 360) || "Open this conversation in Intercom for the full message.";
  const tags = Array.isArray(conversation.tags?.tags)
    ? conversation.tags.tags.flatMap((entry) => {
        const name = entry && typeof entry === "object" && "name" in entry
          ? text(entry.name)
          : "";
        return name ? [name] : [];
      })
    : [];
  return {
    channel: text(source.delivered_as) || "intercom",
    customer,
    id,
    open: conversation.open === true,
    preview,
    priority: ["high", "urgent"].includes(text(conversation.priority).toLowerCase()) ? "High" : "Normal",
    read: conversation.read === true,
    state: state(conversation.state),
    subject,
    ...(tags.length > 0 ? { tags } : {}),
    updatedAt: timestamp(conversation.updated_at) ?? new Date(0).toISOString(),
    waitingSince: timestamp(conversation.waiting_since),
  };
}

export async function getCustomerSupportInbox(signal?: AbortSignal) {
  const token = process.env.INTERCOM_ACCESS_TOKEN?.trim();
  if (!token) throw new IntercomSupportError("Intercom is not connected to Company Brain.", 503);

  const response = await fetch(`${INTERCOM_API}/conversations?per_page=50`, {
    cache: "no-store",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
      "Intercom-Version": INTERCOM_VERSION,
    },
    signal,
  });
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new IntercomSupportError("Intercom needs to be reconnected.", 503);
    }
    throw new IntercomSupportError("Intercom conversations are temporarily unavailable.");
  }

  const payload = await response.json() as IntercomConversationList;
  const values = Array.isArray(payload.conversations) ? payload.conversations : [];
  const cases = values.flatMap((value) => {
    const supportCase = mapConversation(value);
    return supportCase ? [supportCase] : [];
  });
  let openCount = 0;
  let waitingCount = 0;
  let unreadCount = 0;
  for (const supportCase of cases) {
    if (supportCase.open) openCount += 1;
    if (supportCase.open && supportCase.waitingSince) waitingCount += 1;
    if (!supportCase.read) unreadCount += 1;
  }
  return {
    cases,
    connected: true as const,
    metrics: {
      fetchedCount: cases.length,
      openCount,
      totalCount: typeof payload.total_count === "number" ? payload.total_count : cases.length,
      unreadCount,
      waitingCount,
    },
  };
}
