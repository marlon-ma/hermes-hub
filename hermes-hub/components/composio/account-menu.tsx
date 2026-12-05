"use client";

import { MoreVertical, Power, RefreshCw, Unplug } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { composioAccountName } from "@/components/composio/permission-badge";
import type { ComposioAccount } from "@/components/composio/workspace";

// Kebab menu for one connected Composio account: reconnect (re-runs the
// hosted Connect Link for the same toolkit), turn on/off, disconnect.
// Same custom overflow-menu pattern as the legacy Google account rows —
// no radix dropdown-menu dependency.

export function ComposioAccountMenu({
  account,
  disabled,
  onDisconnect,
  onReconnect,
  onSetEnabled,
}: {
  account: ComposioAccount;
  disabled: boolean;
  onDisconnect: () => void;
  onReconnect: () => void;
  onSetEnabled: (enabled: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function handlePointerDown(event: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  const enabled = account.status === "active";

  return (
    <div className="connector-menu" ref={rootRef}>
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={`Account actions for ${composioAccountName(account)}`}
        className="icon-button"
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
        type="button"
      >
        <MoreVertical aria-hidden="true" size={16} />
      </button>
      {open ? (
        <div className="connector-menu-panel" role="menu">
          <button
            className="connector-menu-item"
            onClick={() => { setOpen(false); onReconnect(); }}
            role="menuitem"
            type="button"
          >
            <RefreshCw aria-hidden="true" size={14} /> Reconnect
          </button>
          <button
            className="connector-menu-item"
            onClick={() => { setOpen(false); onSetEnabled(!enabled); }}
            role="menuitem"
            type="button"
          >
            <Power aria-hidden="true" size={14} /> {enabled ? "Turn off" : "Turn on"}
          </button>
          <button
            className="connector-menu-item connector-menu-item-danger"
            onClick={() => { setOpen(false); onDisconnect(); }}
            role="menuitem"
            type="button"
          >
            <Unplug aria-hidden="true" size={14} /> Disconnect
          </button>
        </div>
      ) : null}
    </div>
  );
}
