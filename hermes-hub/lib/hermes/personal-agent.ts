import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";

export type PersonalAgentSetup = {
  createdAt: string | null;
  displayName: string | null;
  purpose: string | null;
  requestedTools: string[] | null;
  status: string | null;
};

export const PERSONAL_AGENT_FALLBACK_NAME = "My Saad";

/**
 * Read the caller's personal agent setup (name, purpose, requested tools).
 * RLS-scoped to the owner; returns null when setup has not run yet.
 */
export async function readPersonalAgentSetup(
  supabase: SupabaseClient,
  userId: string,
): Promise<PersonalAgentSetup | null> {
  const { data } = await supabase
    .from("personal_agent_setups")
    .select("display_name,purpose,requested_tools,status,created_at")
    .eq("user_id", userId)
    .maybeSingle();
  if (!data) return null;
  return {
    createdAt: typeof data.created_at === "string" ? data.created_at : null,
    displayName: typeof data.display_name === "string" ? data.display_name : null,
    purpose: typeof data.purpose === "string" ? data.purpose : null,
    requestedTools: Array.isArray(data.requested_tools)
      ? data.requested_tools.filter((entry): entry is string => typeof entry === "string")
      : null,
    status: typeof data.status === "string" ? data.status : null,
  };
}

/** The user's chosen agent name, or the fallback before setup runs. */
export function personalAgentName(setup: PersonalAgentSetup | null): string {
  const name = setup?.displayName?.trim();
  return name && name.length > 0 ? name : PERSONAL_AGENT_FALLBACK_NAME;
}
