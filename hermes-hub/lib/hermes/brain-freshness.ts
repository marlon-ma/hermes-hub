// Client-safe review-by/date helpers for the Company Brain freshness
// lifecycle. The release manifest jsonb is the single source of truth:
// each manifest item may carry
//   review_after_days: number | null   (null = evergreen, absent = default 90)
//   review_confirmed_at: ISO string    (set by [Still accurate])
// and the effective review-by date is computed from the release's
// approved_at/activated_at — the same rule apply_brain_release.py uses when it
// stamps `review_by:` into item frontmatter, so the Hub and the runtime agree.

export const DEFAULT_REVIEW_DAYS = 90;
export const REVIEW_CYCLE_OPTIONS = [30, 90, 180] as const;
/** Items enter the "Getting stale" queue this many days before they are due. */
export const STALE_WINDOW_DAYS = 14;

export type ManifestReviewEntry = {
  candidate_id?: unknown;
  item_kind?: unknown;
  title?: unknown;
  path?: unknown;
  credited_to?: unknown;
  review_after_days?: unknown;
  review_confirmed_at?: unknown;
};

export type ReleaseReviewSource = {
  approved_at?: string | null;
  activated_at?: string | null;
};

export function manifestEntries(manifest: unknown): ManifestReviewEntry[] {
  if (!manifest || typeof manifest !== "object") return [];
  const items = (manifest as { items?: unknown }).items;
  return Array.isArray(items)
    ? items.filter((entry): entry is ManifestReviewEntry => Boolean(entry) && typeof entry === "object")
    : [];
}

/** The item's review-by instant, or null for evergreen/uncomputable.
 *  Pre-feature manifests (no review_after_days key) default to 90 days from
 *  activation, per the freshness spec's compatibility rule. */
export function reviewByDate(
  entry: ManifestReviewEntry,
  release: ReleaseReviewSource,
): Date | null {
  let days: number = DEFAULT_REVIEW_DAYS;
  if ("review_after_days" in entry) {
    const raw = entry.review_after_days;
    if (raw === null) return null; // explicit "No review needed"
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return null;
    days = Math.min(raw, 3650);
  }
  const base =
    typeof entry.review_confirmed_at === "string" && entry.review_confirmed_at
      ? entry.review_confirmed_at
      : release.approved_at || release.activated_at || null;
  if (!base) return null;
  const start = new Date(base);
  if (Number.isNaN(start.getTime())) return null;
  return new Date(start.getTime() + days * 24 * 3600 * 1000);
}

export type StaleQueueRow = {
  candidateId: string;
  itemKind: string;
  title: string;
  reviewBy: string; // ISO
  pastDue: boolean;
};

/** Rows for the "Getting stale" panel: due within STALE_WINDOW_DAYS or past
 *  due, ascending. Evergreen items never appear. */
export function staleQueue(
  manifest: unknown,
  release: ReleaseReviewSource,
  now: Date = new Date(),
): StaleQueueRow[] {
  const horizon = now.getTime() + STALE_WINDOW_DAYS * 24 * 3600 * 1000;
  const rows: StaleQueueRow[] = [];
  for (const entry of manifestEntries(manifest)) {
    const due = reviewByDate(entry, release);
    if (!due || due.getTime() > horizon) continue;
    if (typeof entry.candidate_id !== "string" || typeof entry.title !== "string") continue;
    rows.push({
      candidateId: entry.candidate_id,
      itemKind: typeof entry.item_kind === "string" ? entry.item_kind : "knowledge",
      title: entry.title,
      reviewBy: due.toISOString(),
      pastDue: due.getTime() < now.getTime(),
    });
  }
  return rows.sort((a, b) => a.reviewBy.localeCompare(b.reviewBy));
}

/** True when every item is evergreen — the panel hides entirely then, rather
 *  than rendering an empty shell. */
export function allEvergreen(manifest: unknown, release: ReleaseReviewSource): boolean {
  const entries = manifestEntries(manifest);
  return entries.length > 0 && entries.every((entry) => reviewByDate(entry, release) === null);
}

/** Review-due lookup keyed by candidate_id, for surfaces (Knowledge Library)
 *  that show an amber "Review due" dot next to stale items. */
export function reviewDueByCandidate(
  manifest: unknown,
  release: ReleaseReviewSource,
  now: Date = new Date(),
): Map<string, boolean> {
  const map = new Map<string, boolean>();
  for (const entry of manifestEntries(manifest)) {
    if (typeof entry.candidate_id !== "string") continue;
    const due = reviewByDate(entry, release);
    map.set(entry.candidate_id, Boolean(due && due.getTime() < now.getTime()));
  }
  return map;
}
