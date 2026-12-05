"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * Amber chip that trails the "Approvals" nav label with the pending approval
 * count. It refreshes on mount, when the window regains focus, and when
 * approval-list.tsx dispatches "hermes:approval-resolved" after a decision.
 * A failed fetch is swallowed — the count must never keep a link from working.
 */
export function NavApprovalBadge() {
  const [count, setCount] = useState(0);

  const refresh = useCallback(async () => {
    try {
      const response = await fetch("/api/approvals", { headers: { Accept: "application/json" } });
      if (!response.ok) return;
      const payload = (await response.json()) as { count?: number };
      setCount(typeof payload.count === "number" && payload.count > 0 ? payload.count : 0);
    } catch {
      // Leave the last known count in place; navigation stays usable regardless.
    }
  }, []);

  useEffect(() => {
    // refresh() only ever setState()s after an awaited fetch, so this is not the
    // synchronous cascading-render the rule guards against — it is a one-time
    // load kicked off on mount.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
    function onSignal() {
      void refresh();
    }
    window.addEventListener("focus", onSignal);
    window.addEventListener("hermes:approval-resolved", onSignal);
    return () => {
      window.removeEventListener("focus", onSignal);
      window.removeEventListener("hermes:approval-resolved", onSignal);
    };
  }, [refresh]);

  if (count <= 0) return null;
  return (
    <span className="nav-approval-badge" aria-label={`${count} awaiting your decision`}>
      {count > 99 ? "99+" : count}
    </span>
  );
}
