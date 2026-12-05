import "server-only";

import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { previewMode, previewVariant } from "@/lib/hermes/preview";
import { previewBrowserControl, previewRuntimeState } from "@/lib/hermes/preview-fixtures";
import { hasSupabaseConfig } from "@/lib/supabase/config";
import { createClient } from "@/lib/supabase/server";
import { BROWSER_ACTIVE_STATES, BROWSER_PAGE_SIZE } from "@/lib/browser-experience";

export type BrowserAgentOption = {
  /** Browser installation ID, used for policies and session control. */
  id: string;
  /** Definition ID, used by /agents/[agentId] chat routes. */
  agentDefinitionId: string;
  name: string;
  enabled: boolean;
  allowedDomains: string[];
  maximumActionLevel: number;
  allowSharedLiveView: boolean;
};

export type BrowserProfile = {
  id: string;
  displayName: string;
  trustDomain: string;
  status: "needs_auth" | "ready" | "revoked";
  provider: "steel" | "agent_browser";
};

export type BrowserSession = {
  id: string;
  /** The agent installation this session belongs to — lets the agent page
   *  show only its own browser work. */
  installationId: string | null;
  agentDefinitionId?: string | null;
  profileId: string | null;
  agentName: string;
  domain: string;
  action: string;
  status: string;
  executionMode: "ephemeral_safe" | "persistent_profile";
  provider: "steel" | "agent_browser";
  liveViewReference: string | null;
  createdAt: string;
  errorMessage: string | null;
  /** Recent action ids/statuses for chat correlation. Full details load on demand. */
  actions: BrowserAction[];
  actionCount?: number;
};

export type BrowserAction = {
  id: string;
  action: string;
  args: Record<string, unknown>;
  status: "pending" | "running" | "succeeded" | "failed" | "denied";
  result: Record<string, unknown>;
  errorMessage: string | null;
  createdAt: string;
};

export type BrowserControlData = {
  agents: BrowserAgentOption[];
  profiles: BrowserProfile[];
  sessions: BrowserSession[];
  available: boolean;
  message?: string;
  hasMore?: boolean;
  nextOffset?: number;
  scopeAgentId?: string;
};

export async function getBrowserControlData(identity: DashboardIdentity, options: { offset?: number; agentId?: string; activeOnly?: boolean } = {}): Promise<BrowserControlData> {
  const offset = options.offset ?? 0;
  if (previewMode) {
    const ready = previewRuntimeState(await previewVariant())?.status === "ready";
    const preview = previewBrowserControl(ready);
    return { ...preview, agents: preview.agents.filter(a => !options.agentId || a.id === options.agentId), sessions: preview.sessions.filter(s => (!options.agentId || s.installationId === options.agentId) && (!options.activeOnly || BROWSER_ACTIVE_STATES.has(s.status))).slice(offset, offset + BROWSER_PAGE_SIZE), scopeAgentId: options.agentId, hasMore: false, nextOffset: offset + BROWSER_PAGE_SIZE };
  }
  if (!hasSupabaseConfig) return { agents: [], profiles: [], sessions: [], available: true };

  try {
    const supabase = await createClient();
    let sessionQuery = supabase.from("browser_sessions")
      .select("id,installation_id,browser_profile_id,status,requested_domain,requested_action,execution_mode,provider,live_view_reference,created_at,error_message,action_counts:browser_actions(count)")
      .eq("organization_id", identity.organizationId).eq("owner_user_id", identity.userId);
    if (options.agentId) sessionQuery = sessionQuery.eq("installation_id", options.agentId);
    if (options.activeOnly) sessionQuery = sessionQuery.in("status", ["queued", "awaiting_approval", "starting", "running", "paused", "takeover"]);
    const [installationsResult, profilesResult, sessionsResult] = await Promise.all([
      supabase
        .from("agent_installations")
        .select("id,agent_definition_id,display_name,agent_browser_policies(enabled,allowed_domains,maximum_action_level,allow_shared_live_view)")
        .eq("organization_id", identity.organizationId)
        .eq("owner_user_id", identity.userId)
        .order("updated_at", { ascending: false }),
      supabase
        .from("browser_profiles")
        .select("id,display_name,trust_domain,status,provider")
        .eq("organization_id", identity.organizationId)
        .eq("owner_user_id", identity.userId)
        .order("updated_at", { ascending: false }),
      sessionQuery.order("created_at", { ascending: false }).order("id", { ascending: false }).range(offset, offset + BROWSER_PAGE_SIZE),
    ]);

    if (installationsResult.error) throw installationsResult.error;
    if (profilesResult.error) throw profilesResult.error;
    if (sessionsResult.error) throw sessionsResult.error;
    const sessionIds = (sessionsResult.data ?? []).slice(0, BROWSER_PAGE_SIZE).map(session => session.id);
    const actionsResult = sessionIds.length ? await supabase.from("browser_actions")
      .select("id,browser_session_id,action,status,created_at")
      .eq("organization_id", identity.organizationId).eq("owner_user_id", identity.userId)
      .in("browser_session_id", sessionIds).order("created_at", { ascending: false }).limit(100)
      : { data: [], error: null };
    if (actionsResult.error) throw actionsResult.error;

    const installationNames = new Map<string, string>();
    const definitionIds = new Map<string, string>();
    const actionsBySession = new Map<string, BrowserAction[]>();
    for (const row of actionsResult.data ?? []) {
      const sessionActions = actionsBySession.get(row.browser_session_id) ?? [];
      if (sessionActions.length >= 10) continue;
      sessionActions.push({
        id: row.id,
        action: row.action,
        args: {},
        status: row.status,
        result: {},
        errorMessage: null,
        createdAt: row.created_at,
      });
      actionsBySession.set(row.browser_session_id, sessionActions);
    }
    const agents: BrowserAgentOption[] = [];
    for (const installation of installationsResult.data ?? []) {
      installationNames.set(installation.id, installation.display_name);
      definitionIds.set(installation.id, installation.agent_definition_id);
      const relation = installation.agent_browser_policies;
      const policy = Array.isArray(relation) ? relation[0] : relation;
      if (!policy) continue;
      agents.push({
        id: installation.id,
        agentDefinitionId: installation.agent_definition_id,
        name: installation.display_name,
        enabled: policy.enabled === true,
        allowedDomains: policy.allowed_domains ?? [],
        maximumActionLevel: policy.maximum_action_level ?? 0,
        allowSharedLiveView: policy.allow_shared_live_view === true,
      });
    }

    return {
      available: true,
      agents: options.agentId ? agents.filter(agent => agent.id === options.agentId) : agents,
      scopeAgentId: options.agentId,
      hasMore: (sessionsResult.data?.length ?? 0) > BROWSER_PAGE_SIZE,
      nextOffset: offset + BROWSER_PAGE_SIZE,
      profiles: (profilesResult.data ?? []).map((profile) => ({
        id: profile.id,
        displayName: profile.display_name,
        trustDomain: profile.trust_domain,
        status: profile.status,
        provider: profile.provider,
      })),
      sessions: (sessionsResult.data ?? []).slice(0, BROWSER_PAGE_SIZE).map((session) => ({
        id: session.id,
        installationId: session.installation_id ?? null,
        agentDefinitionId: definitionIds.get(session.installation_id ?? "") ?? null,
        profileId: session.browser_profile_id,
        agentName: installationNames.get(session.installation_id ?? "") ?? "Personal agent",
        domain: session.requested_domain ?? "—",
        action: session.requested_action,
        status: session.status,
        executionMode: session.execution_mode,
        provider: session.provider ?? "steel",
        liveViewReference: session.live_view_reference && process.env.BROWSER_LIVEVIEW_SECRET && process.env.BROWSER_PUBLIC_VIEW_BASE_URL
          ? `/api/browser/sessions/${session.id}/live-view` : null,
        createdAt: session.created_at,
        errorMessage: session.error_message,
        actions: actionsBySession.get(session.id) ?? [],
        actionCount: session.action_counts?.[0]?.count ?? 0,
      })),
    };
  } catch (error) {
    const message = error && typeof error === "object" && "message" in error && typeof error.message === "string"
      ? error.message
      : "Browser Gateway data is not available.";
    return { agents: [], profiles: [], sessions: [], available: false, message };
  }
}
