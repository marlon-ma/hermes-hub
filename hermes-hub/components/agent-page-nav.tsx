import { Brain, Building2 } from "lucide-react";
import Link from "next/link";
import { SegmentedTabs } from "@/components/ui";
import { officeChatHref } from "@/lib/office-chat-target";

export type AgentPageTab = "chat" | "routines" | "tasks" | "results" | "messages" | "notebooks" | "memory" | "share";

/**
 * Per-agent sub-navigation: Chat (default), Tasks (this agent's kanban board),
 * Results (what its scheduled runs produced), Notebooks, Memory (what it has
 * learned in its own workspace), Share (who else can see it).
 * Tasks and Results sit ahead of Memory because the deliverables an agent
 * produces — digests, reports, files — are its most useful surface after
 * the conversation itself.
 *
 * Renders as a segmented pill strip (SegmentedTabs with hrefs; the active link
 * carries aria-current="page"). `workspace-tabs` stays on the nav so the
 * shared tab selectors and e2e locators keep matching.
 *
 * `actions` renders at the trailing edge (lifecycle controls), so the page has
 * one row that answers both "where am I" and "what can I do to this agent".
 *
 * `officeAgentId` adds two deep links into the 3D office for this agent: the
 * chat pane beside its desk ("Chat at desk" — the same conversation this page
 * holds, with the agent animated while it answers) and its brain editor. It is
 * the office-side agent id (the display name when it is office-addressable —
 * lib/office-agent-id.ts), so callers pass null for agents the office cannot
 * resolve and both actions hide. `officeWorkspace` is which office the desk is
 * in — the workspace whose runtime the installation runs on.
 */
export function AgentPageNav({
  agentId,
  active,
  actions,
  officeAgentId,
  officeWorkspace = "company",
}: {
  agentId: string;
  active: AgentPageTab;
  actions?: React.ReactNode;
  officeAgentId?: string | null;
  officeWorkspace?: "company" | "personal";
}) {
  const tabs: { id: AgentPageTab; label: string; href: string }[] = [
    { id: "chat", label: "Chat", href: `/agents/${agentId}` },
    { id: "tasks", label: "Tasks", href: `/agents/${agentId}/tasks` },
    { id: "routines", label: "Routines", href: `/agents/${agentId}/routines` },
    { id: "results", label: "Results", href: `/agents/${agentId}/results` },
    { id: "messages", label: "Messages", href: `/agents/${agentId}/messages` },
    { id: "notebooks", label: "Notebooks", href: `/agents/${agentId}/notebooks` },
    { id: "memory", label: "Memory", href: `/agents/${agentId}/memory` },
    { id: "share", label: "Share", href: `/agents/${agentId}/share` },
  ];
  return (
    <div className="agent-page-nav-row">
      <SegmentedTabs className="agent-page-nav workspace-tabs" items={tabs} label="Agent pages" value={active} />
      {actions || officeAgentId ? (
        <div className="agent-page-nav-actions">
          {officeAgentId ? (
            <>
              <Link
                className="soft-button"
                href={officeChatHref(officeAgentId, officeWorkspace)}
                title="Open the office with this conversation beside the agent's desk"
              >
                <Building2 size={13} /> Chat at desk
              </Link>
              <Link
                className="soft-button"
                href={`/office?focus=${encodeURIComponent(officeAgentId)}&edit=brain${officeWorkspace === "personal" ? "&workspace=personal" : ""}`}
              >
                <Brain size={13} /> Open brain editor
              </Link>
            </>
          ) : null}
          {actions}
        </div>
      ) : null}
    </div>
  );
}
