import { notFound } from "next/navigation";
import { connection } from "next/server";
import { AgentDetailView } from "@/components/agent-detail-view";
import { SharedAgentView } from "@/components/shared-agent-view";
import { getBrowserControlData, type BrowserControlData } from "@/lib/hermes/browser-control";
import { previewMode } from "@/lib/hermes/preview";
import { previewBrowserControl, previewMyAgents } from "@/lib/hermes/preview-fixtures";
import {
  agentChatLabel,
  agentChatPrefix,
  agentChatPrompt,
} from "@/lib/agent-chat-surfaces";
import { loadAgentChatSurface } from "@/lib/hermes/agent-chat-sessions";
import {
  CHAT_COMPANY_MODELS,
  type ChatModelOption,
} from "@/lib/hermes/chat-model-options";
import { MODEL_CATALOG } from "@/lib/hermes/model-catalog";
import {
  type DashboardIdentity,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import { chatRecoveryPrincipal } from "@/lib/hermes/chat-recovery-principal";
import { resolveAuthorizedRuntime } from "@/lib/hermes/runtime-target";
import { createClient } from "@/lib/supabase/server";
import type { SharedAgentTask } from "@/components/shared-agent-tasks";

function firstNameOf(displayName: string): string | undefined {
  const first = displayName.trim().split(/\s+/)[0];
  return first && first.length > 0 ? first : undefined;
}

/** The suggestion chips under the composer, same set the old agent chat used. */
function agentSuggestions(displayName: string, directProfile: string | null): string[] {
  return directProfile
    ? [
      "Run your job now and show me the result",
      "What did you do most recently?",
      "What are you working on right now?",
    ]
    : [
      `Run ${displayName} now and show me the result`,
      `What did ${displayName} do most recently?`,
      `Change what ${displayName} covers`,
      `Change when ${displayName} runs`,
    ];
}

// Only providers the routing sync actually switches the personal runtime to
// are offered. Anthropic/OpenRouter keys are stored-but-unrouted today; a
// pick from them would be sent to the company upstream and 400, so they must
// never present as usable models. Keep in sync with model_routing_sync.py.
// Must match app/api/hermes/chat/route.ts: every provider the Model Gateway
// can route (OpenAI-wire upstreams). Google is stored-but-unrouted.
const WIRED_PROVIDERS = new Set(["deepseek", "openai", "anthropic", "openrouter"]);

async function loadPersonalModelOptions(identity: DashboardIdentity): Promise<ChatModelOption[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("model_connections")
    .select("provider,default_model")
    .eq("organization_id", identity.organizationId)
    .eq("user_id", identity.userId)
    .eq("status", "connected");
  return (data ?? []).flatMap((row) => {
    const provider = row.provider;
    const id = row.default_model;
    if (!WIRED_PROVIDERS.has(provider) || typeof id !== "string" || id.trim().length === 0) {
      return [];
    }
    const label = MODEL_CATALOG.find((candidate) => candidate.id === provider)?.label ?? provider;
    return [{
      id: id.trim(),
      label: id.trim(),
      note: label,
      provider,
      source: "personal" as const,
    }];
  });
}

/** The conversation this agent's page opens in: the one it was last left in
 *  when that was recent, otherwise a new id. Both render branches need it, and
 *  the display name it is titled with only exists inside each of them. */
function agentConversationSurface(
  identity: DashboardIdentity,
  agentId: string,
  displayName: string,
  directProfile: string | null = null,
) {
  return loadAgentChatSurface({
    // Direct chat lists the agent profile's own sessions; via-Saad lists the
    // workspace sessions this surface seeded. Same prefix either way.
    agentId: directProfile ? agentId : undefined,
    fallbackTitle: agentChatLabel(displayName),
    identity,
    prefix: agentChatPrefix(agentId),
    resumeTitle: agentChatLabel(displayName),
    seedPrompt: directProfile ? "" : agentChatPrompt(displayName),
  });
}

type SupabaseServerClient = Awaited<ReturnType<typeof createClient>>;

/** Which office shows this installation's desk: the personal office when it
 *  runs on the personal runtime, the company office otherwise. A routing
 *  failure (no personal runtime yet) is not this page's problem — the desk
 *  link then points at the company office, where a shared agent would be. */
async function resolveOfficeWorkspace(
  identity: DashboardIdentity,
  runtimeId: string,
): Promise<"company" | "personal"> {
  if (!runtimeId) return "company";
  try {
    const personal = await resolveAuthorizedRuntime(identity, "personal");
    return personal.runtimeId === runtimeId ? "personal" : "company";
  } catch {
    return "company";
  }
}

/**
 * The grantee's read-only view. Everything here is either RLS-visible to the
 * caller already (definition, published version, presence, their own grant) or
 * aggregate-only via the shared_agent_task_stats definer RPC. The "Published
 * results" list from agent_workspace_artifacts is deliberately absent: those
 * tables are being dropped (migration 42).
 */
async function renderSharedAgent(
  supabase: SupabaseServerClient,
  identity: DashboardIdentity,
  definition: { id: string; name: string; description: string; owner_user_id: string | null },
) {
  const [versionResult, presenceResult, grantsResult] = await Promise.all([
    supabase
      .from("agent_versions")
      .select("instructions,manifest,review_status,created_at")
      .eq("agent_definition_id", definition.id)
      .eq("review_status", "published")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
    supabase
      .from("agent_presence_snapshots")
      .select("status,summary")
      .eq("agent_definition_id", definition.id)
      .limit(1)
      .maybeSingle(),
    supabase
      .from("agent_share_grants")
      .select("role,office_visibility,scope,expires_at,granted_by_user_id,grantee_type,grantee_user_id")
      .eq("agent_definition_id", definition.id)
      .is("revoked_at", null),
  ]);

  // The caller's own grant wins over an org-wide one; expired grants count for
  // nothing (RLS already hides revoked ones, but expiry is a timestamp check).
  const now = Date.now();
  const grants = (grantsResult.data ?? []).filter(
    (grant) => !grant.expires_at || Date.parse(grant.expires_at) > now,
  );
  const grant =
    grants.find((entry) => entry.grantee_type === "user" && entry.grantee_user_id === identity.userId)
    ?? grants.find((entry) => entry.grantee_type === "organization")
    ?? null;
  // No unexpired grant for this user or their org: this agent was never
  // shared with them (or the share expired/was revoked). Without this check
  // any org member could open any agent's read-only page with grant defaults
  // (role "viewer", office_visibility "presence") — a page that should not
  // exist reads as a real one instead of 404.
  if (!grant) notFound();

  // "Shared by {name}" via the display-name lookup grant. The setups row may
  // not resolve (no Saad yet) — attribution then falls back to "a teammate".
  const granterId = grant?.granted_by_user_id ?? definition.owner_user_id;
  const ownerResult = granterId
    ? await supabase
      .from("personal_agent_setups")
      .select("display_name,user_id")
      .eq("user_id", granterId)
      .maybeSingle()
    : { data: null };

  const role = grant?.role ?? "viewer";
  const officeVisibility = grant?.office_visibility ?? "presence";
  const scope = (grant?.scope === "chat" || grant?.scope === "both" ? grant.scope : "tasks") as "tasks" | "chat" | "both";
  const canSeeStats = officeVisibility === "activity" || officeVisibility === "outputs";
  let stats = null;
  if (canSeeStats) {
    const { data } = await supabase.rpc("shared_agent_task_stats", {
      target_definition_id: definition.id,
    });
    const row = Array.isArray(data) ? data[0] : data;
    if (row && typeof row === "object") {
      const record = row as Record<string, unknown>;
      stats = {
        totalRecent: Number(record.total_recent ?? 0),
        doneRecent: Number(record.done_recent ?? 0),
        runningNow: Number(record.running_now ?? 0),
        blockedNow: Number(record.blocked_now ?? 0),
      };
    }
  }

  // Tasks-scoped grants mirror the agent's kanban rows. The assignee slug is
  // the same published manifest field shared_agent_task_stats resolves, so the
  // board view and the counts can never disagree about which cards belong to
  // this agent. RLS lets this query return rows only while the grant is active.
  let tasks: SharedAgentTask[] | null = null;
  if (scope === "tasks" || scope === "both") {
    const manifestSlug =
      versionResult.data && typeof versionResult.data.manifest === "object" && versionResult.data.manifest !== null
        ? (versionResult.data.manifest as { slug?: unknown }).slug
        : null;
    if (typeof manifestSlug === "string" && manifestSlug.trim()) {
      const { data: taskRows } = await supabase
        .from("runtime_agent_tasks")
        .select("runtime_id,task_id,assignee,title,status,result,task_created_at,completed_at,synced_at")
        .eq("organization_id", identity.organizationId)
        .ilike("assignee", manifestSlug.trim())
        .order("task_created_at", { ascending: false })
        .limit(50);
      tasks = (taskRows ?? []).map((row) => ({
        completedAt: row.completed_at,
        createdAt: row.task_created_at,
        result: row.result,
        runtimeId: row.runtime_id,
        status: row.status,
        syncedAt: row.synced_at,
        taskId: row.task_id,
        title: row.title,
      }));
    }
  }

  return (
    <SharedAgentView
      agentId={definition.id}
      canManage={role === "manager"}
      canEditDescription={grants.some((entry) => entry.role === "manager" && entry.grantee_user_id === identity.userId)}
      description={definition.description}
      displayName={definition.name}
      expiresAt={grant?.expires_at ?? null}
      instructions={versionResult.data?.instructions ?? null}
      officeVisibility={officeVisibility}
      ownerLabel={ownerResult.data?.display_name ?? null}
      presence={presenceResult.data ?? null}
      role={role}
      scope={scope}
      stats={stats}
      tasks={tasks}
    />
  );
}

export default async function AgentDetailPage({ params, searchParams }: { params: Promise<{ agentId: string }>; searchParams: Promise<{ prefill?: string; browserTask?: string }> }) {
  await connection();
  const identity = await requireDashboardIdentity();
  const { agentId } = await params;
  const query = await searchParams;
  const initialDraft = typeof query.prefill === "string" ? query.prefill.trim().slice(0, 500) : undefined;
  const browserTaskId = typeof query.browserTask === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(query.browserTask) ? query.browserTask : undefined;
  if (agentId === "my-saad") notFound();

  // Every other hub page has a preview branch, so the agent chat is reachable
  // on a laptop too.
  if (previewMode) {
    const agent = previewMyAgents(true).find((entry) => entry.id === agentId);
    if (!agent) notFound();
    const browser = previewBrowserControl(true);
    const browserInstallationId = browser.agents.find(entry => entry.agentDefinitionId === agentId)?.id;
    return (
      <AgentDetailView
        agentId={agentId}
        browserData={{ ...browser, scopeAgentId: browserInstallationId, agents: browser.agents.filter(a => a.agentDefinitionId === agentId), sessions: browser.sessions.filter(s => s.agentDefinitionId === agentId) }}
        initialDraft={browserTaskId ? initialDraft : undefined}
        browserTaskId={browserTaskId}
        canEditDescription
        conversation={await agentConversationSurface(identity, agentId, agent.name)}
        description={agent.description}
        displayName={agent.name}
        firstName={firstNameOf(identity.displayName)}
        installationStatus={agent.status === "paused" ? "paused" : "active"}
        modelOptions={CHAT_COMPANY_MODELS}
        recoveryPrincipal={chatRecoveryPrincipal(identity)}
        suggestions={agentSuggestions(agent.name, null)}
      />
    );
  }

  const supabase = await createClient();
  const [definitionResult, installationResult] = await Promise.all([
    supabase
      .from("agent_definitions")
      .select("id,name,description,owner_user_id")
      .eq("id", agentId)
      .eq("organization_id", identity.organizationId)
      .maybeSingle(),
    supabase
      .from("agent_installations")
      .select("id,display_name,agent_version_id,profile,status,runtime_id")
      .eq("agent_definition_id", agentId)
      .eq("organization_id", identity.organizationId)
      .eq("owner_user_id", identity.userId)
      .maybeSingle(),
  ]);
  const definition = definitionResult.data;
  const installation = installationResult.data;
  if (!definition) notFound();
  // Visible definition, no installation of your own: this is what a share
  // grant looks like from the grantee's side. It used to be a 404 — every
  // sharing promise the product makes dead-ended right here.
  if (!installation) {
    if (definition.owner_user_id === identity.userId) notFound();
    return renderSharedAgent(supabase, identity, definition);
  }

  // Registrar-built agents carry their own profile; the conversation then goes
  // to the agent itself. Legacy skill-only agents keep the via-Saad surface.
  const directProfile =
    typeof installation.profile === "string"
    && installation.profile.trim()
    && installation.profile.trim() !== "default"
      ? installation.profile.trim()
      : null;

  // The version check, the model list, the browser surface, and the
  // conversation only need the identity and the installation, so they all
  // start at once instead of as four sequential round-trips.
  const [{ data: version }, personalModels, browserData, conversation, officeWorkspace] = await Promise.all([
    supabase
      .from("agent_versions")
      .select("id")
      .eq("id", installation.agent_version_id)
      .eq("organization_id", identity.organizationId)
      .maybeSingle(),
    loadPersonalModelOptions(identity),
    getBrowserControlData(identity, { agentId: installation.id }),
    agentConversationSurface(identity, agentId, installation.display_name, directProfile),
    resolveOfficeWorkspace(identity, String(installation.runtime_id ?? "")),
  ]);
  // An installation without its pinned version has nothing to talk about — the
  // chat needs a defined agent to open. Keep the gate so a dangling
  // installation 404s instead of rendering an empty conversation.
  if (!version) notFound();

  // Scope the shared surface to this installation: only this agent's sessions
  // and policies show, while the owner's browser identities stay available for
  // new sessions. The button reads "Browser · off" when no policy is set.
  const scopedBrowser: BrowserControlData = {
    ...browserData,
    scopeAgentId: installation.id,
    agents: browserData.agents.filter((agent) => agent.id === installation.id),
    sessions: browserData.sessions.filter((session) => session.installationId === installation.id),
  };

  return (
    <AgentDetailView
      agentId={agentId}
      browserData={scopedBrowser}
      conversation={conversation}
      initialDraft={browserTaskId ? initialDraft : undefined}
        browserTaskId={browserTaskId}
      canEditDescription={definition.owner_user_id === identity.userId}
      description={definition.description}
      displayName={installation.display_name}
      directProfile={directProfile}
      firstName={firstNameOf(identity.displayName)}
      installationStatus={typeof installation.status === "string" ? installation.status : null}
      modelOptions={[...CHAT_COMPANY_MODELS, ...personalModels]}
      officeWorkspace={officeWorkspace}
      recoveryPrincipal={chatRecoveryPrincipal(identity)}
      suggestions={agentSuggestions(installation.display_name, directProfile)}
    />
  );
}
