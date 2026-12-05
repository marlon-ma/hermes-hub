"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * Count beside "Tasks" of explicit requests for input. Runtime issues and
 * automatic retries never count as a question for the user. Same shape as NavAttentionBadge: mount + focus refresh, and a
 * failed fetch never touches the link. Polls slowly while open so a card
 * that blocks while you are elsewhere in the Hub still shows up.
 */
export function NavTasksBadge() {
  const [count, setCount] = useState(0);

  const refresh = useCallback(async () => {
    try {
      const response = await fetch("/api/tasks/attention", { headers: { Accept: "application/json" } });
      if (!response.ok) return;
      const payload = (await response.json()) as { count?: number };
      setCount(typeof payload.count === "number" && payload.count > 0 ? payload.count : 0);
    } catch {
      // Leave the last known count in place.
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
    const onSignal = () => { if (document.visibilityState === "visible") void refresh(); };
    window.addEventListener("focus", onSignal);
    document.addEventListener("visibilitychange", onSignal);
    const timer = setInterval(onSignal, 90_000);
    return () => {
      window.removeEventListener("focus", onSignal);
      document.removeEventListener("visibilitychange", onSignal);
      clearInterval(timer);
    };
  }, [refresh]);

  if (count <= 0) return null;
  return (
    <span
      className="nav-approval-badge"
      aria-label={`${count} task${count === 1 ? "" : "s"} await${count === 1 ? "s" : ""} your input`}
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}
