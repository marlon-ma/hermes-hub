"use client"; // Error boundaries must be Client Components

import { CircleAlert } from "lucide-react";
import Link from "next/link";
import { useEffect } from "react";
import { Panel } from "@/components/ui";

/**
 * Route-group error boundary. Without it a thrown server error on any hub tab
 * fell through to app/global-error.tsx, which replaces the whole document —
 * the sidebar, the header and the way back all vanished with the page that
 * failed. This keeps the Hub chrome, names the tab that broke, and offers the
 * same retry the root boundary does. Reporting mirrors global-error.tsx: a
 * minimal body-free record to the first-party route, best effort.
 *
 * Rendered as an empty state inside a raised panel (the ui-empty vocabulary
 * with an h1 in the title slot, so the page still has a heading).
 */
export default function HubError({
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
    <div className="page">
      <Panel pad="none" className="hub-error-panel" role="alert">
        <div className="ui-empty" data-tone="plain">
          <span className="ui-empty-icon"><CircleAlert aria-hidden="true" /></span>
          <h1 className="page-title ui-empty-title">Couldn’t load this page</h1>
          <p className="page-description ui-empty-description">
            Try loading it again. You can still use the sidebar to open another page.
            {error.digest ? <> Reference: <code>{error.digest}</code></> : null}
          </p>
          <div className="hub-error-actions ui-empty-actions">
            <button className="primary-button" onClick={() => retry()} type="button">Try again</button>
            <Link className="ghost-button" href="/home">Go home</Link>
          </div>
        </div>
      </Panel>
    </div>
  );
}
