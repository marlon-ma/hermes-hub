/**
 * Typed postMessage contract between the embedded 3D office and its hub shell
 * (office-hub unification, Task 3.3). Navigation and presence only — ids and
 * enums cross the boundary, never task or chat payloads. The hub keeps an
 * identical copy of this union in `hermes-hub/lib/office-bridge.ts`; the two
 * files must stay in lockstep, and both sides drop any message whose origin is
 * not their own (the office is served same-origin under /office3d via Caddy
 * path routing).
 */

/** Hub → office: focus an agent's desk, open the kanban board, open an
 *  agent's brain editor (the hub Agents page deep-links into the office's
 *  identity/memory editing surface), announce that the hub hosts the chat
 *  surface beside the frame (so the office hands its chat clicks over instead
 *  of opening its own dock), or mirror a hub-side chat turn onto a desk. */
export type HubToOfficeMessage =
  | { v: 1; type: "office:focus-agent"; agentId: string }
  | { v: 1; type: "office:open-board"; taskId?: string }
  | { v: 1; type: "office:edit-agent"; agentId: string }
  | { v: 1; type: "office:chat-host" }
  | {
      v: 1;
      type: "office:agent-activity";
      agentId: string;
      state: OfficeAgentActivityState;
      /** The tool the agent is using right now (a short label), when known. */
      tool?: string;
      /** A trimmed preview of the reply that just landed, for the desk's
       *  speech bubble. Carried only with state "replied". */
      preview?: string;
    };

/** working: a turn runs (optionally with a tool); replied: a reply landed
 *  (optionally with its preview); idle: the desk is free again. */
export type OfficeAgentActivityState = "working" | "idle" | "replied";
export const OFFICE_ACTIVITY_TOOL_MAX = 64;
export const OFFICE_ACTIVITY_PREVIEW_MAX = 240;

/** Office → hub: open the chat pane for an agent (or the office's main agent
 *  when no id is given), navigate to a task drawer, a conversation, or the
 *  hub's Agents pages (the runtime fleet is created and managed there, so the
 *  office create flow hands off instead of pretending to provision). */
export type OfficeToHubMessage =
  | { v: 1; type: "hub:open-chat"; agentId?: string }
  | { v: 1; type: "hub:open-task"; taskId: string }
  | { v: 1; type: "hub:open-conversation"; conversationId: string }
  | { v: 1; type: "hub:open-agents"; path?: string }
  | { v: 1; type: "hub:open-path"; path: string };

/** The hub routes the office may deep-link to by path. Anything else is
 *  dropped — the office never gets to send the shell to an arbitrary URL. */
export const HUB_OPEN_PATH_PREFIXES = ["/agents", "/skills", "/connections", "/tasks", "/home"] as const;

const MAX_ID_LENGTH = 256;

function isId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_ID_LENGTH;
}

function isActivityState(value: unknown): value is OfficeAgentActivityState {
  return value === "working" || value === "idle" || value === "replied";
}

function isShortText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && !/[\r\n]/.test(value);
}

/** hub:open-path may only steer to an allowlisted hub route. */
function isHubPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    HUB_OPEN_PATH_PREFIXES.some((prefix) => value === prefix || value.startsWith(`${prefix}/`) || value.startsWith(`${prefix}?`)) &&
    value.length <= MAX_ID_LENGTH &&
    !value.includes("//") &&
    !/\s/.test(value)
  );
}

/** hub:open-agents may only steer within the hub's /agents routes. */
function isAgentsPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.startsWith("/agents") &&
    value.length <= MAX_ID_LENGTH &&
    !value.includes("//") &&
    !/\s/.test(value)
  );
}

/** True when the record carries no keys beyond the envelope and `allowed`. */
function onlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(record).every((key) => key === "v" || key === "type" || allowed.includes(key));
}

/** Origin check + envelope shape (`{v: 1, type: string}`); null drops it. */
function envelope(
  event: { origin: string; data: unknown },
  expectedOrigin: string,
): Record<string, unknown> | null {
  if (!expectedOrigin || event.origin !== expectedOrigin) return null;
  const data = event.data;
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  if (record.v !== 1 || typeof record.type !== "string") return null;
  return record;
}

/** Parses a hub-originated message; unknown types and bad ids are dropped. */
export function parseHubToOfficeMessage(
  event: { origin: string; data: unknown },
  expectedOrigin: string,
): HubToOfficeMessage | null {
  const record = envelope(event, expectedOrigin);
  if (!record) return null;
  if (record.type === "office:focus-agent" && isId(record.agentId)) {
    return { v: 1, type: "office:focus-agent", agentId: record.agentId };
  }
  if (record.type === "office:open-board") {
    if (record.taskId === undefined) return { v: 1, type: "office:open-board" };
    if (isId(record.taskId)) return { v: 1, type: "office:open-board", taskId: record.taskId };
  }
  if (record.type === "office:edit-agent" && isId(record.agentId)) {
    return { v: 1, type: "office:edit-agent", agentId: record.agentId };
  }
  if (record.type === "office:chat-host") {
    return onlyKeys(record, []) ? { v: 1, type: "office:chat-host" } : null;
  }
  if (
    record.type === "office:agent-activity" &&
    isId(record.agentId) &&
    isActivityState(record.state) &&
    onlyKeys(record, ["agentId", "state", "tool", "preview"])
  ) {
    const message: HubToOfficeMessage = { v: 1, type: "office:agent-activity", agentId: record.agentId, state: record.state };
    if (record.tool !== undefined) {
      if (!isShortText(record.tool, OFFICE_ACTIVITY_TOOL_MAX)) return null;
      message.tool = record.tool;
    }
    if (record.preview !== undefined) {
      if (typeof record.preview !== "string" || record.preview.length > OFFICE_ACTIVITY_PREVIEW_MAX) return null;
      if (record.preview) message.preview = record.preview;
    }
    return message;
  }
  return null;
}

/** Parses an office-originated message (mirror of the hub-side guard, kept
 *  here so both directions of the contract are testable from either side). */
export function parseOfficeToHubMessage(
  event: { origin: string; data: unknown },
  expectedOrigin: string,
): OfficeToHubMessage | null {
  const record = envelope(event, expectedOrigin);
  if (!record) return null;
  if (record.type === "hub:open-chat") {
    // The parent chooses the workspace and the conversation; the office may
    // only name which agent's desk the chat belongs to — no content, files,
    // or arbitrary URL.
    if (!onlyKeys(record, ["agentId"])) return null;
    if (record.agentId === undefined) return { v: 1, type: "hub:open-chat" };
    return isId(record.agentId) ? { v: 1, type: "hub:open-chat", agentId: record.agentId } : null;
  }
  if (record.type === "hub:open-task" && isId(record.taskId)) {
    return { v: 1, type: "hub:open-task", taskId: record.taskId };
  }
  if (record.type === "hub:open-conversation" && isId(record.conversationId)) {
    return { v: 1, type: "hub:open-conversation", conversationId: record.conversationId };
  }
  if (record.type === "hub:open-agents") {
    if (record.path === undefined) return { v: 1, type: "hub:open-agents" };
    if (isAgentsPath(record.path)) return { v: 1, type: "hub:open-agents", path: record.path };
  }
  if (record.type === "hub:open-path" && isHubPath(record.path)) {
    return { v: 1, type: "hub:open-path", path: record.path };
  }
  return null;
}

/** The slice of `window` the poster needs — injectable for tests. */
type BridgeHost = {
  parent: { postMessage: (message: unknown, targetOrigin: string) => void } | null;
  location: { origin: string };
};

/**
 * Posts a navigation message to the hub shell. No-op (false) when the office
 * is not embedded — standalone claw3d has no hub to talk to. The target origin
 * is pinned to our own origin, so a foreign parent never receives the message.
 */
export function postToHub(message: OfficeToHubMessage, host?: BridgeHost | null): boolean {
  const w = host ?? (typeof window === "undefined" ? null : (window as unknown as BridgeHost));
  if (!w?.parent || (w.parent as unknown) === (w as unknown)) return false;
  w.parent.postMessage(message, w.location.origin);
  return true;
}
