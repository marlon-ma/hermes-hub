/**
 * Agent status vocabulary shared by the hub grid and its data loaders.
 *
 * Two sources feed one union: installation lifecycle statuses (active, draft,
 * needs_auth, paused, provisioning, ready, offline) and the office presence
 * vocabulary the bridge posts into agent_presence_snapshots (ready, working,
 * waiting, needs_you, paused, offline). Pure module — no server-only import —
 * so the grid client code and node --test can both use it.
 */

const agentStatuses = [
  "active",
  "draft",
  "needs_auth",
  "needs_you",
  "offline",
  "paused",
  "provisioning",
  "ready",
  "retired",
  "waiting",
  "working",
] as const;

export type AgentStatus = (typeof agentStatuses)[number];

export const agentStatusLabels: Record<AgentStatus, string> = {
  active: "Active",
  draft: "Draft",
  needs_auth: "Needs connection",
  needs_you: "Needs you",
  offline: "Offline",
  paused: "Paused",
  provisioning: "Provisioning",
  ready: "Ready",
  retired: "Retired",
  waiting: "Waiting",
  working: "Working",
};

export function normalizeAgentStatus(value: string): AgentStatus {
  return (agentStatuses as readonly string[]).includes(value) ? (value as AgentStatus) : "offline";
}

/**
 * The one-line detail shown under the status pill. Presence summaries are only
 * trustworthy while the office reports the agent as live (working/waiting) —
 * under any settled status the snapshot text is stale narration, so it hides.
 */
export function presenceSubtitle(status: AgentStatus, statusDetail: string): string | null {
  if (status !== "working" && status !== "waiting") return null;
  const detail = statusDetail.trim();
  return detail ? detail : null;
}

/**
 * The runtime-scoped definition slug the registrar mints for a container
 * profile: left(normalized name, 53) + "-" + first 8 hex of the runtime id
 * (20260806080000_runtime_agent_registrar.sql). Mirrored here so the hub can
 * go assignee name → definition without a SQL round-trip per candidate.
 */
export function runtimeScopedAgentSlug(agentName: string, runtimeId: string): string {
  const normalized = agentName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 53);
  return `${normalized}-${runtimeId.replace(/-/g, "").slice(0, 8)}`;
}

export type AgentDefinitionRef = {
  id: string;
  name: string;
  slug: string | null;
};

/**
 * Which hub definition a kanban assignee name refers to. Mirrors the presence
 * upsert's lookup (20260825160000_office_presence_upsert.sql): the
 * runtime-scoped slug wins, then a case-insensitive display-name match. Null
 * when the assignee has no hub definition — the board roster is wider than
 * the registry, so that is not an error.
 */
export function matchAssigneeDefinition(
  assignee: string,
  runtimeId: string,
  definitions: AgentDefinitionRef[],
): AgentDefinitionRef | null {
  const key = assignee.trim();
  if (!key) return null;
  const scoped = runtimeScopedAgentSlug(key, runtimeId);
  const bySlug = definitions.find((definition) => definition.slug === scoped);
  if (bySlug) return bySlug;
  const lower = key.toLowerCase();
  return definitions.find((definition) => definition.name.trim().toLowerCase() === lower) ?? null;
}

/**
 * The task drawer's one-line presence strip: "<Agent> is working — <summary>".
 * Live statuses only, same rule as presenceSubtitle — a settled agent showing
 * yesterday's narration next to a card would read as a lie.
 */
export function presenceStripLine(agentName: string, status: AgentStatus, summary: string): string | null {
  const name = agentName.trim();
  if (!name) return null;
  if (status !== "working" && status !== "waiting") return null;
  const verb = status === "working" ? "is working" : "is waiting";
  const detail = presenceSubtitle(status, summary);
  return detail ? `${name} ${verb} — ${detail}` : `${name} ${verb}`;
}
