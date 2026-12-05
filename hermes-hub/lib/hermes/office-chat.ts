import "server-only";

import { agentChatLabel, agentChatPrefix } from "@/lib/agent-chat-surfaces";
import { loadAgentChatSurface } from "@/lib/hermes/agent-chat-sessions";
import {
  matchAssigneeDefinition,
  normalizeAgentStatus,
  type AgentDefinitionRef,
  type AgentStatus,
} from "@/lib/hermes/agent-presence";
import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import {
  getRuntimeConversationMessages,
  HermesRuntimeError,
} from "@/lib/hermes/runtime-client";
import type { RuntimeConversationMessage, RuntimeWorkspaceMode } from "@/lib/hermes/runtime-queue";
import { resolveAuthorizedRuntime } from "@/lib/hermes/runtime-target";
import {
  isOfficeMainAgentId,
  officeConversationId,
  officeMainAgentName,
  type OfficeChatTarget,
} from "@/lib/office-chat-target";
import { createClient } from "@/lib/supabase/server";

type OfficeAgentMatch = {
  definitionId: string;
  name: string;
  /** The installation's own runtime profile, or null for skill-only agents. */
  profile: string | null;
  status: AgentStatus | null;
};

/**
 * Which of the caller's agents sits at an office desk. Office ids are kanban
 * assignee names — container profile names — so the installation's profile is
 * the exact match; the presence upsert's lookup (scoped slug, then display
 * name) is the fallback, the same rule the task drawer's presence strip uses.
 * Only the caller's own installations qualify: direct chat needs ownership
 * (resolveAuthorizedAgentTarget), and a desk that is someone else's agent is
 * simply not a direct target.
 */
async function matchOfficeAgent(
  identity: DashboardIdentity,
  runtimeId: string,
  officeAgentId: string,
): Promise<OfficeAgentMatch | null> {
  const supabase = await createClient();
  const installationResult = await supabase
    .from("agent_installations")
    .select("id,agent_definition_id,display_name,profile,status")
    .eq("organization_id", identity.organizationId)
    .eq("owner_user_id", identity.userId)
    .eq("runtime_id", runtimeId)
    .in("status", ["active", "paused"]);
  if (installationResult.error) return null;
  const installations = installationResult.data ?? [];
  if (installations.length === 0) return null;

  const byProfile = installations.find(
    (row) => typeof row.profile === "string" && row.profile.trim() === officeAgentId,
  );
  let definitionId: string | null = byProfile ? String(byProfile.agent_definition_id) : null;
  let name = byProfile && typeof byProfile.display_name === "string" ? byProfile.display_name : "";

  if (!definitionId) {
    const definitionResult = await supabase
      .from("agent_definitions")
      .select("id,name,slug")
      .in("id", installations.map((row) => row.agent_definition_id));
    if (definitionResult.error) return null;
    const match = matchAssigneeDefinition(
      officeAgentId,
      runtimeId,
      (definitionResult.data ?? []) as AgentDefinitionRef[],
    );
    if (!match) return null;
    definitionId = match.id;
    name = match.name;
  }

  const installation = installations.find((row) => row.agent_definition_id === definitionId);
  if (!installation) return null;
  const profile = typeof installation.profile === "string" ? installation.profile.trim() : "";

  const presenceResult = await supabase
    .from("agent_presence_snapshots")
    .select("status")
    .eq("agent_definition_id", definitionId)
    .eq("installation_id", installation.id)
    .maybeSingle();

  return {
    definitionId,
    name: name || (typeof installation.display_name === "string" ? installation.display_name : officeAgentId),
    profile: profile && profile !== "default" ? profile : null,
    status: presenceResult.data?.status ? normalizeAgentStatus(presenceResult.data.status) : null,
  };
}

/** Empty when the office never opened this desk's conversation; every other
 *  runtime failure still surfaces. */
async function officeSessionMessages(input: {
  conversationId: string;
  identity: DashboardIdentity;
  target: Awaited<ReturnType<typeof resolveAuthorizedRuntime>>["target"];
  workspaceMode: RuntimeWorkspaceMode;
}): Promise<RuntimeConversationMessage[]> {
  try {
    return await getRuntimeConversationMessages(input);
  } catch (error) {
    if (error instanceof HermesRuntimeError && error.status === 404) return [];
    throw error;
  }
}

/**
 * The conversation the office chat pane opens for one desk. See
 * OfficeChatTarget for the two shapes; the choice is made here, server-side,
 * from the caller's own installations, so the client never decides which
 * profile a turn is routed to.
 */
export async function resolveOfficeChatTarget(
  identity: DashboardIdentity,
  workspaceMode: RuntimeWorkspaceMode,
  officeAgentId: string,
): Promise<OfficeChatTarget> {
  const { runtimeId, target } = await resolveAuthorizedRuntime(identity, workspaceMode);
  const isMain = isOfficeMainAgentId(officeAgentId);
  const match = isMain ? null : await matchOfficeAgent(identity, runtimeId, officeAgentId);

  if (match?.profile) {
    const label = agentChatLabel(match.name);
    const surface = await loadAgentChatSurface({
      agentId: match.definitionId,
      fallbackTitle: label,
      identity,
      prefix: agentChatPrefix(match.definitionId),
      resumeTitle: label,
      seedPrompt: "",
    });
    return {
      kind: "agent",
      officeAgentId,
      agentId: match.definitionId,
      name: match.name,
      status: match.status,
      conversationId: surface.conversationId,
      history: surface.history,
      messages: surface.messages,
      workspaceMode: "personal",
      href: `/agents/${match.definitionId}`,
    };
  }

  const conversationId = officeConversationId(officeAgentId);
  const messages = await officeSessionMessages({ conversationId, identity, target, workspaceMode });
  const workspace = workspaceMode === "personal" ? "&workspace=personal" : "";
  return {
    kind: "workspace",
    officeAgentId,
    name: match?.name ?? (isMain ? officeMainAgentName(workspaceMode) : officeAgentId),
    status: match?.status ?? null,
    viaWorkspace: Boolean(match),
    conversationId,
    messages,
    workspaceMode,
    href: `/home?conversation=${encodeURIComponent(conversationId)}${workspace}`,
  };
}
