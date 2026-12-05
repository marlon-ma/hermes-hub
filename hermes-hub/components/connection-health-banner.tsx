"use client";

import { LockKeyhole, X } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { Note } from "@/components/ui";

export type ConnectionHealthAlert = {
  id: string;
  accountId: string;
  checkedAt: string;
};

export function ConnectionHealthBanner({ alerts }: { alerts: ConnectionHealthAlert[] }) {
  // Dismissal is deliberately not persisted: while reauthorization is still
  // required the next visit should surface it again — Saad genuinely cannot
  // read mail until the owner acts.
  const [dismissed, setDismissed] = useState<string[]>([]);

  const visible = alerts.filter((alert) => !dismissed.includes(alert.id));
  if (visible.length === 0) return null;
  const alert = visible[0];
  const label = alert.accountId === "default" ? "Google" : `Google (${alert.accountId})`;

  return (
    <Note className="connection-health-note" icon={<LockKeyhole aria-hidden="true" size={15} />} role="alert" tone="attention">
      <span className="connection-health-copy">
        <strong>{label} lost its authorization.</strong> Saad can&#8217;t read your mail until you
        reconnect.
      </span>
      <span className="ui-inline connection-health-actions" data-gap="sm">
        <Link className="secondary-button" href="/connections">
          Reconnect
        </Link>
        <button
          aria-label="Dismiss"
          className="ghost-button"
          onClick={() => setDismissed((current) => [...current, alert.id])}
          type="button"
        >
          <X aria-hidden="true" size={14} />
        </button>
      </span>
    </Note>
  );
}
