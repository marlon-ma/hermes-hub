import { isRecord } from "./chat-ui-parts.ts";
export type CompanyBrainSearchHit = {
  approvedAt: string;
  href?: string;
  id: string;
  kind: string;
  releaseVersion: number;
  snippet: string;
  title: string;
};

export type CompanyBrainSearchPayload = {
  items: CompanyBrainSearchHit[];
  message?: string;
};

const MAX_INLINE_RESULTS = 5;

function clipped(value: unknown, length: number): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, length) : null;
}

function safeHref(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2_048) return undefined;
  if (value.startsWith("/")) return value.startsWith("//") ? undefined : value;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

function parseHit(value: unknown): CompanyBrainSearchHit | null {
  if (!isRecord(value)) return null;
  const approvedAt = clipped(value.approvedAt ?? value.approved_at, 80);
  const id = clipped(value.id, 120);
  const kind = clipped(value.kind ?? value.type, 40);
  const releaseVersion = value.releaseVersion ?? value.release_version;
  const rawSnippet = clipped(value.snippet ?? value.text ?? value.content, 2_000);
  const title = clipped(value.title ?? value.name, 120);
  if (!approvedAt || Number.isNaN(Date.parse(approvedAt)) || !id || !kind ||
      typeof releaseVersion !== "number" || !Number.isFinite(releaseVersion) ||
      !rawSnippet || !title) {
    return null;
  }
  const href = safeHref(value.href ?? value.url);
  return {
    approvedAt,
    ...(href ? { href } : {}),
    id,
    kind,
    releaseVersion,
    snippet: rawSnippet.replace(/<[^>]+>/g, "").slice(0, 600),
    title,
  };
}

export function parseCompanyBrainSearchPayload(value: unknown): CompanyBrainSearchPayload {
  if (!isRecord(value)) return { items: [] };
  const rows = Array.isArray(value.items)
    ? value.items
    : Array.isArray(value.results) ? value.results : [];
  const items = rows.flatMap((item) => {
    const parsed = parseHit(item);
    return parsed ? [parsed] : [];
  }).slice(0, MAX_INLINE_RESULTS);
  const message = clipped(value.message, 200);
  return { items, ...(message ? { message } : {}) };
}

export function parseCompanyBrainToolResult(value: unknown): CompanyBrainSearchPayload | null {
  let candidate = value;
  for (let depth = 0; depth < 4; depth += 1) {
    if (!isRecord(candidate)) return null;
    if (Array.isArray(candidate.items) || Array.isArray(candidate.results)) {
      return parseCompanyBrainSearchPayload(candidate);
    }
    if (candidate.structuredContent !== undefined) {
      candidate = candidate.structuredContent;
      continue;
    }
    if (candidate.result !== undefined) {
      candidate = candidate.result;
      continue;
    }
    return null;
  }
  return null;
}
