"use client";

import { createElement, useEffect, useState } from "react";

/**
 * Relative label for a timestamp — "Just now", "4m ago", "3h ago", "2d ago",
 * then an absolute date once past a week. The absolute fallback grows a year
 * only when it differs from the current one, so "Aug 6" stays terse this year
 * while "Aug 6, 2025" disambiguates older rows.
 */
export function relativeTime(iso: string, now = Date.now()): string {
  const target = new Date(iso);
  const diffMinutes = Math.round((now - target.getTime()) / 60_000);
  if (diffMinutes < 1) return "Just now";
  if (diffMinutes < 60) return `${diffMinutes}m ago`;
  const diffHours = Math.round(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.round(diffHours / 24);
  if (diffDays < 7) return `${diffDays}d ago`;
  const includeYear = target.getFullYear() !== new Date(now).getFullYear();
  return target.toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    ...(includeYear ? { year: "numeric" } : {}),
  });
}

/** Full local timestamp for the hover title — e.g. "Aug 6, 2026, 2:14 PM". */
export function absoluteTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

// One 60s interval feeds every mounted <RelativeTime>, so a sidebar of a hundred
// rows still ticks off a single timer. Subscribers register on mount and the
// interval only exists while at least one is listening.
const subscribers = new Set<() => void>();
let intervalId: ReturnType<typeof setInterval> | null = null;

function subscribeToTick(listener: () => void): () => void {
  subscribers.add(listener);
  if (intervalId === null && typeof window !== "undefined") {
    intervalId = setInterval(() => {
      for (const notify of subscribers) notify();
    }, 60_000);
  }
  return () => {
    subscribers.delete(listener);
    if (subscribers.size === 0 && intervalId !== null) {
      clearInterval(intervalId);
      intervalId = null;
    }
  };
}

/**
 * A `<small>` that shows relativeTime(iso) and re-renders on the shared tick so
 * "4m ago" never goes stale. The initial state is seeded from the same pure
 * function the server rendered, and a mount effect immediately reconciles to the
 * client clock — suppressHydrationWarning covers the sub-minute case where the
 * two land in different buckets, without introducing a per-row timer.
 */
export function RelativeTime({ iso, className }: { iso: string; className?: string }) {
  const [label, setLabel] = useState(() => relativeTime(iso));
  useEffect(() => {
    const update = () => setLabel(relativeTime(iso));
    update();
    return subscribeToTick(update);
  }, [iso]);
  return createElement(
    "small",
    { className, suppressHydrationWarning: true, title: absoluteTime(iso) },
    label,
  );
}

