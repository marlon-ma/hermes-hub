// i18n readiness — NOT translation. One place owns the locale, the writing
// direction, and every Intl formatter, so that when Stack's staff need
// Arabic (likely, given Egypt) the work is "change two constants and add a
// dictionary", not "audit 35 components for toLocaleString calls".
//
// Deliberately isomorphic: no "server-only", no Node imports — client
// components format numbers too. See docs/I18N_READINESS.md for the rules
// new code is expected to follow.

/** The single source of truth for the product locale. A future locale picker
 *  replaces this constant with a per-user value; nothing else changes. */
export const LOCALE = "en";

export const RTL_LOCALES = new Set(["ar", "fa", "he", "ur"]);

export type TextDirection = "ltr" | "rtl";

export function directionFor(locale: string): TextDirection {
  const language = locale.toLowerCase().split("-")[0];
  return RTL_LOCALES.has(language) ? "rtl" : "ltr";
}

/** The document direction for the current locale — `<html dir>` reads this. */
export const DIR: TextDirection = directionFor(LOCALE);

// ── Formatters ──────────────────────────────────────────────────────────────
// Intl instances are cached: constructing them is measurably expensive and
// every list row formats at least one date.

const dateFormat = new Intl.DateTimeFormat(LOCALE, { day: "numeric", month: "short" });
const dateWithYearFormat = new Intl.DateTimeFormat(LOCALE, {
  day: "numeric", month: "short", year: "numeric",
});
const dateTimeFormat = new Intl.DateTimeFormat(LOCALE, { dateStyle: "medium", timeStyle: "short" });
const numberFormat = new Intl.NumberFormat(LOCALE);
const relativeFormat = new Intl.RelativeTimeFormat(LOCALE, { numeric: "auto" });

/** "Aug 7", growing a year only when it differs from the current one. */
export function formatDate(iso: string, now = Date.now()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.getFullYear() === new Date(now).getFullYear()
    ? dateFormat.format(date)
    : dateWithYearFormat.format(date);
}

/** "Aug 7, 2026, 2:14 PM" — hover titles and receipts. */
export function formatDateTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : dateTimeFormat.format(date);
}

export function formatNumber(value: number): string {
  return numberFormat.format(value);
}

/** "in 23 hours" / "2 days ago" — deadline and receipt phrasing that reads the
 *  same in every locale Intl knows about. */
export function formatRelativeDeadline(iso: string, now = Date.now()): string {
  const target = new Date(iso).getTime();
  if (Number.isNaN(target)) return "";
  const diffMinutes = Math.round((target - now) / 60_000);
  if (Math.abs(diffMinutes) < 60) return relativeFormat.format(diffMinutes, "minute");
  const diffHours = Math.round(diffMinutes / 60);
  if (Math.abs(diffHours) < 24) return relativeFormat.format(diffHours, "hour");
  return relativeFormat.format(Math.round(diffHours / 24), "day");
}

/** "512 MB" — binary-ish display sizes, locale-aware digits. */
export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${numberFormat.format(bytes)} B`;
  const units = ["KB", "MB", "GB"] as const;
  let value = bytes;
  let unit: string = "B";
  for (const next of units) {
    if (value < 1024) break;
    value /= 1024;
    unit = next;
  }
  const rounded = value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${numberFormat.format(rounded)} ${unit}`;
}
