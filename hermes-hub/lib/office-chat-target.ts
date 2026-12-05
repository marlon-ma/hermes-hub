// The chat surface beside the 3D office: which conversation a desk click opens
// and where that conversation also lives in the hub. Pure string helpers and
// the wire shape the pane reads, kept free of server imports so both the
// client pane and node --test can use them.
import type { AgentChatSession } from "@/lib/hermes/agent-chat-sessions";
import type { AgentStatus } from "@/lib/hermes/agent-presence";
import type { RuntimeConversationMessage, RuntimeWorkspaceMode } from "@/lib/hermes/runtime-queue";

/** The main desk's id: the runtime's default profile ("default"), the same
 *  name the kanban CLI uses for it — hub-office-adapter.js AGENT_ID. */
export const OFFICE_MAIN_AGENT_ID = "default";

/** Ids the main desk carried before it was the real profile name; office
 *  conversations minted under them ("office-hermes") still open as the main
 *  desk. */
export const OFFICE_LEGACY_MAIN_AGENT_IDS: ReadonlySet<string> = new Set(["hermes"]);

export function isOfficeMainAgentId(agentId: string): boolean {
  return agentId === OFFICE_MAIN_AGENT_ID || OFFICE_LEGACY_MAIN_AGENT_IDS.has(agentId);
}

/** Mirrors the presence upsert's agent-id check (same regex, same limit) —
 *  the only ids the office can carry, so the only ids the pane accepts. */
export const OFFICE_AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function isOfficeAgentId(value: unknown): value is string {
  return typeof value === "string" && OFFICE_AGENT_ID_PATTERN.test(value);
}

/** The office's own conversation for a desk: `office-<agentId>` on the
 *  workspace runtime — the id the office adapter minted when the office still
 *  owned its chat dock, so the transcript continues where it left off. Must
 *  stay in lockstep with officeSessionId() in hub-office-adapter.js and the
 *  OFFICE_CONVERSATION pattern in conversation-origin.ts. */
export function officeConversationId(agentId: string): string {
  return `office-${agentId}`;
}

/** What the main desk is called: the workspace's own assistant. */
export function officeMainAgentName(workspaceMode: RuntimeWorkspaceMode): string {
  return workspaceMode === "company" ? "Stack" : "Saad";
}

function workspaceQuery(workspaceMode: RuntimeWorkspaceMode): string {
  return workspaceMode === "personal" ? "&workspace=personal" : "";
}

/** Open the office with the chat pane on this agent's conversation and the
 *  camera on its desk. */
export function officeChatHref(agentId: string, workspaceMode: RuntimeWorkspaceMode = "company"): string {
  return `/office?chat=${encodeURIComponent(agentId)}${workspaceQuery(workspaceMode)}`;
}

/** Open the office with the camera on this agent's desk, chat pane untouched. */
export function officeFocusHref(agentId: string, workspaceMode: RuntimeWorkspaceMode = "company"): string {
  return `/office?focus=${encodeURIComponent(agentId)}${workspaceQuery(workspaceMode)}`;
}

/**
 * What the pane opens for one desk. Two shapes:
 *
 * - `agent`: the desk maps to a hub agent with its own runtime profile, so the
 *   pane talks to the agent directly — the very conversation its /agents page
 *   opens (same prefix, same profile store). This is the honest target: the
 *   old office dock answered as the workspace runtime under the agent's name.
 * - `workspace`: the main desk, an unmatched roster entry, or a legacy
 *   skill-only agent. The conversation is the office's `office-<id>` session
 *   on the workspace runtime, the one Ask Stack / My Saad list with the Office
 *   badge.
 */
export type OfficeChatTarget =
  | {
      kind: "agent";
      officeAgentId: string;
      /** The hub agent definition id — what /api/hermes/chat routes on. */
      agentId: string;
      name: string;
      status: AgentStatus | null;
      conversationId: string;
      history: AgentChatSession[];
      messages: RuntimeConversationMessage[];
      workspaceMode: "personal";
      /** The agent's full page in the hub. */
      href: string;
    }
  | {
      kind: "workspace";
      officeAgentId: string;
      name: string;
      status: AgentStatus | null;
      /** True when the desk is a hub agent that has no direct profile yet: the
       *  workspace runtime answers on its behalf, and the pane says so. */
      viaWorkspace: boolean;
      conversationId: string;
      messages: RuntimeConversationMessage[];
      workspaceMode: RuntimeWorkspaceMode;
      /** The same conversation in the full chat surface. */
      href: string;
    };
