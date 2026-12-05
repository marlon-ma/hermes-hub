import "server-only";

import {
  matchAssigneeDefinition,
  normalizeAgentStatus,
  type AgentDefinitionRef,
  type AgentStatus,
} from "@/lib/hermes/agent-presence";
import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { previewMode, previewVariant } from "@/lib/hermes/preview";
import {
  previewLibraryTemplates,
  previewMyAgents,
  previewOfficeAgents,
  previewRuntimeState,
} from "@/lib/hermes/preview-fixtures";
import { hasSupabaseConfig } from "@/lib/supabase/config";
import { createClient } from "@/lib/supabase/server";

export type { AgentStatus } from "@/lib/hermes/agent-presence";

/** Who can reach an agent. Replaces comparing `ownerLabel` strings in the UI. */
export type AgentScope = "private" | "shared_out" | "shared_in" | "company";

export type HubAgent = {
  browserEnabled: boolean;
  description: string;
  id: string;
  kind: "company_brain" | "company_service" | "company_template" | "personal_agent";
  name: string;
  ownerLabel: string;
  role?: "viewer" | "runner" | "collaborator" | "manager";
  /** Set by getAgentDirectory. Derived from kind/ownerLabel when absent. */
  scope?: AgentScope;
  status: AgentStatus;
  statusDetail: string;
};

export function agentScope(agent: HubAgent): AgentScope {
  if (agent.scope) return agent.scope;
  if (agent.kind === "company_brain" || agent.kind === "company_service") return "company";
  if (agent.ownerLabel === "Shared with you") return "shared_in";
  if (agent.ownerLabel === "You · shared") return "shared_out";
  if (agent.ownerLabel === "Stack") return "company";
  return "private";
}

export type AgentDirectory = {
  agents: HubAgent[];
  available: boolean;
  personalRuntimeReady: boolean;
  message?: string;
};

/**
 * One list for what used to be /agents and /office.
 *
 * The two sources genuinely differ — installations are what you run, definitions
 * are what exists org-wide — so this merges rather than replaces them. The
 * shared_out case needs no extra query: getOfficeData already drops your own
 * *unshared* personal agents, so an agent of yours appearing in both is, by
 * construction, one you have shared.
 */
export async function getAgentDirectory(
  identity: DashboardIdentity,
  options: { includeRetired?: boolean } = {},
): Promise<AgentDirectory> {
  const [mine, office] = await Promise.all([getMyAgentsData(identity, options), getOfficeData(identity)]);
  const sharedOut = new Set(office.agents.map((agent) => agent.id));
  const seen = new Set<string>();
  const agents: HubAgent[] = [];

  for (const agent of mine.agents) {
    seen.add(agent.id);
    const owned = agent.kind === "personal_agent" && agent.ownerLabel === "Only you";
    agents.push({
      ...agent,
      scope: owned
        ? (sharedOut.has(agent.id) ? "shared_out" : "private")
        : agent.kind === "company_template" ? "private" : agentScope(agent),
    });
  }
  for (const agent of office.agents) {
    if (seen.has(agent.id)) continue;
    seen.add(agent.id);
    agents.push({ ...agent, scope: agentScope(agent) });
  }

  return {
    agents,
    available: mine.available && office.available,
    message: mine.message ?? office.message,
    personalRuntimeReady: mine.personalRuntimeReady,
  };
}

export type OfficeData = {
  agents: HubAgent[];
  available: boolean;
  message?: string;
};

export type MyAgentsData = {
  agents: HubAgent[];
  available: boolean;
  personalRuntimeReady: boolean;
  message?: string;
};

export type CompanyLibraryData = {
  available: boolean;
  templates: HubAgent[];
  message?: string;
};

type DefinitionRow = {
  description: string;
  id: string;
  kind: "personal_agent" | "company_template" | "company_service";
  lifecycle_status: string;
  name: string;
  owner_user_id: string | null;
};

function unavailable<T extends OfficeData | MyAgentsData | CompanyLibraryData>(value: T, error: unknown): T {
  const message = error && typeof error === "object" && "message" in error && typeof error.message === "string"
    ? error.message
    : "Agent Hub data is not available yet.";
  return { ...value, available: false, message };
}

export async function getOfficeData(identity: DashboardIdentity): Promise<OfficeData> {
  if (previewMode) return { agents: previewOfficeAgents(), available: true };
  if (!hasSupabaseConfig) {
    return { agents: [], available: true };
  }

  try {
    const supabase = await createClient();
    const [companyRuntime, definitions] = await Promise.all([
      supabase
        .from("organization_runtime_instances")
        .select("runtime_id")
        .eq("organization_id", identity.organizationId)
        .eq("workspace_mode", "company")
        .maybeSingle(),
      supabase
        .from("agent_definitions")
        .select("id,name,description,kind,lifecycle_status,owner_user_id")
        .eq("organization_id", identity.organizationId)
        .order("updated_at", { ascending: false }),
    ]);

    if (companyRuntime.error) throw companyRuntime.error;
    if (definitions.error) throw definitions.error;

    const rows = (definitions.data ?? []) as DefinitionRow[];
    const ids = rows.map((row) => row.id);
    const [presenceResult, shareResult] = ids.length
      ? await Promise.all([
        supabase
          .from("agent_presence_snapshots")
          .select("agent_definition_id,status,summary")
          .in("agent_definition_id", ids),
        supabase
          .from("agent_share_grants")
          .select("agent_definition_id,role")
          .in("agent_definition_id", ids)
          .is("revoked_at", null),
      ])
      : [{ data: [], error: null }, { data: [], error: null }];
    if (presenceResult.error) throw presenceResult.error;
    if (shareResult.error) throw shareResult.error;
    const presence = new Map((presenceResult.data ?? []).map((row) => [row.agent_definition_id, row]));
    const shares = new Map((shareResult.data ?? []).map((row) => [row.agent_definition_id, row]));

    const agents: HubAgent[] = [];
    if (companyRuntime.data?.runtime_id) {
      agents.push({
        browserEnabled: false,
        description: "The shared Stack brain: company knowledge, policy, and approved shared tools. Every employee gets a private conversation with it.",
        id: "company-brain",
        kind: "company_brain",
        name: "Ask Stack",
        ownerLabel: "Stack",
        status: "ready",
        statusDetail: "Shared brain · private conversations",
      });
    }

    for (const row of rows) {
      const share = shares.get(row.id);
      if (row.kind === "personal_agent" && row.owner_user_id === identity.userId && !share) continue;
      // Retired agents leave the directory too.
      if (row.lifecycle_status === "archived") continue;
      const snapshot = presence.get(row.id);
      agents.push({
        browserEnabled: false,
        description: row.description,
        id: row.id,
        kind: row.kind,
        name: row.name,
        ownerLabel: row.kind === "company_service" ? "Stack" : row.owner_user_id === identity.userId ? "You · shared" : "Shared with you",
        role: share?.role as HubAgent["role"] | undefined,
        status: normalizeAgentStatus(snapshot?.status ?? row.lifecycle_status),
        statusDetail: snapshot?.summary || (row.kind === "company_service" ? "Company service" : "Shared workspace"),
      });
    }

    return { agents, available: true };
  } catch (error) {
    return unavailable({ agents: [], available: false }, error);
  }
}

export async function getMyAgentsData(
  identity: DashboardIdentity,
  options: { includeRetired?: boolean } = {},
): Promise<MyAgentsData> {
  if (previewMode) {
    const ready = previewRuntimeState(await previewVariant())?.status === "ready";
    return { agents: previewMyAgents(ready), available: true, personalRuntimeReady: ready };
  }
  if (!hasSupabaseConfig) {
    return { agents: [], available: true, personalRuntimeReady: false };
  }

  try {
    const supabase = await createClient();
    const [setupResult, installationResult] = await Promise.all([
      supabase
        .from("personal_agent_setups")
        .select("status")
        .eq("organization_id", identity.organizationId)
        .maybeSingle(),
      supabase
        .from("agent_installations")
        .select("id,display_name,status,agent_definition_id")
        .eq("organization_id", identity.organizationId)
        .order("updated_at", { ascending: false }),
    ]);

    if (setupResult.error) throw setupResult.error;
    if (installationResult.error) throw installationResult.error;

    const installations = installationResult.data ?? [];
    const definitionIds = installations.map((row) => row.agent_definition_id);
    const [definitionResult, policyResult] = await Promise.all([
      definitionIds.length
        ? supabase.from("agent_definitions").select("id,name,description,kind,lifecycle_status,owner_user_id").in("id", definitionIds)
        : Promise.resolve({ data: [], error: null }),
      installations.length
        ? supabase.from("agent_browser_policies").select("installation_id,enabled").in("installation_id", installations.map((row) => row.id))
        : Promise.resolve({ data: [], error: null }),
    ]);
    if (definitionResult.error) throw definitionResult.error;
    if (policyResult.error) throw policyResult.error;

    const definitions = new Map(((definitionResult.data ?? []) as DefinitionRow[]).map((row) => [row.id, row]));
    const policies = new Map((policyResult.data ?? []).map((row) => [row.installation_id, row.enabled]));
    const agents: HubAgent[] = [];
    for (const installation of installations) {
      const definition = definitions.get(installation.agent_definition_id);
      if (!definition) continue;
      // An archived agent is retired, not merely offline: its lifecycle route
      // sets the installation to "archived" and retires the definition. Keep it
      // out of the grid instead of parking it as a permanent "Offline" card —
      // unless the caller asked for the retired shelf, where it shows as
      // "Retired" so it can be restored or deleted for good.
      const retired = installation.status === "archived" || definition.lifecycle_status === "archived";
      if (retired && !options.includeRetired) continue;
      agents.push({
        browserEnabled: policies.get(installation.id) ?? false,
        description: definition.description,
        id: definition.id,
        kind: definition.kind,
        name: installation.display_name,
        ownerLabel: definition.owner_user_id === identity.userId ? "Only you" : "Installed",
        status: retired ? "retired" : normalizeAgentStatus(installation.status),
        statusDetail: retired
          ? "Retired · memory and history kept until deleted"
          : policies.get(installation.id) ? "Browser policy configured" : "Runs inside your Personal runtime",
      });
    }

    return {
      agents,
      available: true,
      personalRuntimeReady: setupResult.data?.status === "ready",
    };
  } catch (error) {
    return unavailable({ agents: [], available: false, personalRuntimeReady: false }, error);
  }
}

export type AssigneePresence = {
  status: AgentStatus;
  summary: string;
};

/**
 * The presence snapshot behind one kanban assignee, for the task drawer's
 * presence strip. Assignee names are container profile names; the mapping to
 * a hub definition mirrors the presence upsert's lookup (scoped slug first,
 * then display name — 20260825160000_office_presence_upsert.sql) via the pure
 * matcher. Presence is decoration on the drawer, so every failure — and an
 * assignee with no definition or no snapshot — is null, never an error.
 */
export async function getAssigneePresence(
  identity: DashboardIdentity,
  runtimeId: string,
  assignee: string,
): Promise<AssigneePresence | null> {
  if (previewMode || !hasSupabaseConfig || !assignee.trim()) return null;
  try {
    const supabase = await createClient();
    const installationResult = await supabase
      .from("agent_installations")
      .select("id,agent_definition_id")
      .eq("organization_id", identity.organizationId)
      .eq("runtime_id", runtimeId)
      .eq("status", "active");
    if (installationResult.error) return null;
    const installations = installationResult.data ?? [];
    if (installations.length === 0) return null;

    const definitionResult = await supabase
      .from("agent_definitions")
      .select("id,name,slug")
      .in("id", installations.map((row) => row.agent_definition_id));
    if (definitionResult.error) return null;
    const match = matchAssigneeDefinition(
      assignee,
      runtimeId,
      (definitionResult.data ?? []) as AgentDefinitionRef[],
    );
    if (!match) return null;
    const installation = installations.find((row) => row.agent_definition_id === match.id);
    if (!installation) return null;

    const presenceResult = await supabase
      .from("agent_presence_snapshots")
      .select("status,summary")
      .eq("agent_definition_id", match.id)
      .eq("installation_id", installation.id)
      .maybeSingle();
    if (presenceResult.error || !presenceResult.data) return null;
    return {
      status: normalizeAgentStatus(presenceResult.data.status ?? ""),
      summary: typeof presenceResult.data.summary === "string" ? presenceResult.data.summary : "",
    };
  } catch {
    return null;
  }
}

export async function getCompanyLibraryData(identity: DashboardIdentity): Promise<CompanyLibraryData> {
  if (previewMode) return { available: true, templates: previewLibraryTemplates() };
  if (!hasSupabaseConfig) return { available: true, templates: [] };
  try {
    const supabase = await createClient();
    const result = await supabase
      .from("agent_definitions")
      .select("id,name,description,kind,lifecycle_status,owner_user_id")
      .eq("organization_id", identity.organizationId)
      .eq("kind", "company_template")
      .eq("lifecycle_status", "published")
      .order("updated_at", { ascending: false });
    if (result.error) throw result.error;
    return {
      available: true,
      templates: ((result.data ?? []) as DefinitionRow[]).map((row) => ({
        browserEnabled: false,
        description: row.description,
        id: row.id,
        kind: "company_template",
        name: row.name,
        ownerLabel: "Stack library",
        status: "ready",
        statusDetail: "Reviewed company template",
      })),
    };
  } catch (error) {
    return unavailable({ available: false, templates: [] }, error);
  }
}
