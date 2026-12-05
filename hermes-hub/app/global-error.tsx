"use client"; // Error boundaries must be Client Components

import { useEffect } from "react";

/**
 * Root error boundary. The DSN is server-only (no NEXT_PUBLIC_ variant by
 * design), so the client reports only a minimal, body-free record to a
 * first-party route that forwards it server-side. Best effort: if the report
 * fails, the user still gets the recovery UI.
 */
export default function GlobalError({
  error,
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  useEffect(() => {
    void fetch("/api/observability/client-error", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: String(error.name ?? "Error").slice(0, 250),
        message: String(error.message ?? "").slice(0, 250),
        digest: error.digest ? String(error.digest).slice(0, 250) : undefined,
      }),
    }).catch(() => undefined);
  }, [error]);

  return (
    // global-error must include html and body tags
    <html lang="en">
      <body style={{ display: "grid", placeItems: "center", minHeight: "100vh", fontFamily: "system-ui, sans-serif" }}>
        <div style={{ textAlign: "center", maxWidth: 420 }}>
          <h2>Something went wrong</h2>
          <p>The page hit an unexpected error. Your data is safe.</p>
          <button type="button" onClick={() => retry()} style={{ padding: "8px 20px", cursor: "pointer" }}>
            Try again
          </button>
        </div>
      </body>
    </html>
  );
}
