/**
 * The 3D office knows agents by their kanban assignee name — the container
 * profile name. The presence relay maps that office id back to a hub
 * definition by scoped slug or a case-insensitive display-name match
 * (supabase/migrations/20260825160000_office_presence_upsert.sql), so going
 * the other way the hub's best office id for an agent is its display name —
 * but only when the name is a valid office agent id. Names the office could
 * never carry (spaces, punctuation, over 64 chars) return null, and callers
 * hide their office deep link instead of sending an id that cannot match.
 */

/** Mirrors the presence upsert's agent-id check (same regex, same limit). */
const OFFICE_AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** The office agent id a hub agent's display name maps to, or null when the
 *  name is not addressable in the office. */
export function officeAgentIdForDisplayName(displayName: string): string | null {
  const trimmed = displayName.trim();
  return OFFICE_AGENT_ID_PATTERN.test(trimmed) ? trimmed : null;
}
