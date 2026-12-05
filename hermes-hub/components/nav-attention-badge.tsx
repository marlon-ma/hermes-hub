"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * Amber count that trails the "Agents" nav label when agents need attention
 * (blocked on their owner, failing, or with a broken schedule). Mirrors
 * NavApprovalBadge: refreshes on mount and window focus, and a failed fetch is
 * swallowed — the count must never keep the link from working.
 */
export function NavAttentionBadge() {
  const [count, setCount] = useState(0);

  const refresh = useCallback(async () => {
    try {
      const response = await fetch("/api/agents/attention", { headers: { Accept: "application/json" } });
      if (!response.ok) return;
      const payload = (await response.json()) as { count?: number };
      setCount(typeof payload.count === "number" && payload.count > 0 ? payload.count : 0);
    } catch {
      // Leave the last known count in place; navigation stays usable regardless.
    }
  }, []);

  useEffect(() => {
    // One-time load on mount plus focus refreshes — same shape (and the same
    // justification for the lint suppression) as NavApprovalBadge.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
    function onSignal() {
      void refresh();
    }
    window.addEventListener("focus", onSignal);
    return () => {
      window.removeEventListener("focus", onSignal);
    };
  }, [refresh]);

  if (count <= 0) return null;
  return (
    <span
      className="nav-approval-badge"
      aria-label={`${count} agent${count === 1 ? "" : "s"} need${count === 1 ? "s" : ""} attention`}
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}
