"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { Globe2, X } from "lucide-react";
import { useState } from "react";
import { BrowserWorkspace } from "@/components/browser-workspace";
import type { BrowserControlData } from "@/lib/hermes/browser-control";

/**
 * The agent page's browser entry: a header button that slides out this agent's
 * own browser workspace — its identities, its sessions, and the policies that
 * bound them. The underlying BrowserWorkspace is the same surface the old
 * /browser route rendered, scoped to one installation.
 */
export function AgentBrowserButton({ initialData }: { initialData: BrowserControlData }) {
  const [open, setOpen] = useState(false);
  const hasEnabled = initialData.agents.some((agent) => agent.enabled);
  const hasPolicy = initialData.agents.length > 0;

  return (
    <>
      <button
        className="chat-model-switch-button"
        onClick={() => setOpen(true)}
        title={hasPolicy ? "Browser sessions and policies for this agent" : "This agent has no browser policy yet"}
        type="button"
      >
        <Globe2 aria-hidden="true" size={14} />
        <span>Browser{hasEnabled ? "" : " · off"}</span>
      </button>

      <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content className="dialog-content task-drawer" style={{ zIndex: 80 }}>
            <div className="task-drawer-head">
              <div className="task-drawer-heading">
                <Dialog.Title className="task-drawer-title">Browser</Dialog.Title>
                <Dialog.Description className="task-drawer-sub">
                  Watch this agent’s browsers, sign in, and manage its website access.
                </Dialog.Description>
              </div>
              <Dialog.Close asChild>
                <button aria-label="Close" className="icon-button" type="button"><X size={17} /></button>
              </Dialog.Close>
            </div>
            <BrowserWorkspace initialData={initialData} scopeAgentId={initialData.scopeAgentId ?? initialData.agents[0]?.id} />
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
