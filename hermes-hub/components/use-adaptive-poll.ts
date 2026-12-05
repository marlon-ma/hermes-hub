"use client";

import { useEffect, useRef } from "react";

/**
 * Polls `fn` on an interval that speeds up while `active` is true (e.g. an
 * operation is in flight) and backs off to `idleMs` otherwise. Paused
 * entirely while the tab is hidden — no point burning a fetch a user cannot
 * see — and fires once immediately when the tab regains focus, so a change
 * that landed while backgrounded shows up right away instead of waiting out
 * a full idle interval.
 */
export function useAdaptivePoll(
  fn: () => void,
  { activeMs, idleMs, active }: { activeMs: number; idleMs: number; active: boolean },
) {
  const fnRef = useRef(fn);
  useEffect(() => {
    fnRef.current = fn;
  }, [fn]);

  useEffect(() => {
    const delay = active ? activeMs : idleMs;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") fnRef.current();
    }, delay);
    return () => clearInterval(timer);
  }, [active, activeMs, idleMs]);

  useEffect(() => {
    function onVisibilityChange() {
      if (document.visibilityState === "visible") fnRef.current();
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);
}
