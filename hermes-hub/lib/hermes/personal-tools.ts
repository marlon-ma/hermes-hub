// Catalog of personal tools a user can ask for while setting up My Saad.
//
// This is a *request*, not a grant. Nothing here connects anything: during
// onboarding the personal runtime does not exist yet. What the user picks is
// stored on `personal_agent_setups.requested_tools` and drives the connect
// prompts they see on Connectors once provisioning finishes, where the actual
// authorization happens through Composio.
//
// The tool ids are pinned by the check constraint in
// 20260806100000_personal_agent_requested_tools.sql. Keep the two in sync.

export const PERSONAL_TOOL_IDS = ["calendar", "drive", "gmail", "slack"] as const;

export type PersonalToolId = (typeof PERSONAL_TOOL_IDS)[number];

export type PersonalToolProvider = {
  id: "google_workspace" | "slack";
  name: string;
  summary: string;
  tools: { id: PersonalToolId; label: string; scope: string }[];
};

export const PERSONAL_TOOL_PROVIDERS: readonly PersonalToolProvider[] = [
  {
    id: "google_workspace",
    name: "Google Workspace",
    summary: "One account, one authorization. Pick only the services you want Saad to reach.",
    // Copy states what Saad can do today. Every external write is currently
    // held for a one-tap approval that isn't wired yet, so promising "Draft and
    // send" here would be false the moment it's read — and a screen that
    // over-promises teaches users to distrust the privacy claims that are real.
    tools: [
      { id: "gmail", label: "Gmail", scope: "Read mail · Drafts and sending need approval" },
      { id: "calendar", label: "Calendar", scope: "View events · Creating needs approval" },
      { id: "drive", label: "Drive", scope: "Read files · Creating needs approval" },
    ],
  },
  {
    id: "slack",
    name: "Slack",
    summary: "Your own Slack identity, kept separate from the company Ask Stack app.",
    // Personal Slack OAuth grants openid/profile/email only — no API scope, so
    // Saad can neither read your messages nor post as you. It links your Slack
    // account so DMs to My Saad route to your runtime.
    tools: [
      { id: "slack", label: "Slack", scope: "Links your account for DM routing — no message access" },
    ],
  },
] as const;

const TOOL_LABELS = new Map(
  PERSONAL_TOOL_PROVIDERS.flatMap((provider) =>
    provider.tools.map((tool) => [tool.id, tool.label] as const),
  ),
);

export function personalToolLabel(id: PersonalToolId) {
  return TOOL_LABELS.get(id) ?? id;
}

/** Returns the sorted, de-duplicated selection, or null when the input is not a
 *  list of known tool ids. Callers reject on null rather than silently dropping. */
export function normalizePersonalTools(value: unknown): PersonalToolId[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return null;
  const known = new Set<string>(PERSONAL_TOOL_IDS);
  if (!value.every((entry): entry is PersonalToolId => typeof entry === "string" && known.has(entry))) {
    return null;
  }
  return [...new Set(value)].sort();
}
