import { randomUUID } from "node:crypto";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { ChatHub } from "@/components/chat-hub";
import { OnboardingChecklist } from "@/components/onboarding-checklist";
import {
  ConnectionHealthBanner,
  type ConnectionHealthAlert,
} from "@/components/connection-health-banner";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { chatRecoveryPrincipal } from "@/lib/hermes/chat-recovery-principal";
import {
  CHAT_COMPANY_MODELS,
  type ChatModelOption,
} from "@/lib/hermes/chat-model-options";
import { MODEL_CATALOG } from "@/lib/hermes/model-catalog";
import { personalAgentName, readPersonalAgentSetup } from "@/lib/hermes/personal-agent";
import { createClient } from "@/lib/supabase/server";
import { previewMode } from "@/lib/hermes/preview";
import { previewConversations } from "@/lib/hermes/preview-fixtures";
import { listDeliveredProjects } from "@/lib/hermes/shared-projects";
import { slackThreadLinks } from "@/lib/hermes/personal-slack";
import { listRuntimeConversations } from "@/lib/hermes/runtime-client";
import { resolveAuthorizedRuntimeTarget } from "@/lib/hermes/runtime-target";
import { hasSupabaseConfig } from "@/lib/supabase/config";
import {
  getPersonalRuntimeState,
} from "@/lib/hermes/runtime-queue";

function firstNameOf(displayName: string): string | undefined {
  const first = displayName.trim().split(/\s+/)[0];
  return first && first.length > 0 ? first : undefined;
}

// Only providers the routing sync actually switches the personal runtime to
// are offered. Anthropic/OpenRouter keys are stored-but-unrouted today; a
// pick from them would be sent to the company upstream and 400, so they must
// never present as usable models. Keep in sync with model_routing_sync.py.
// Must match app/api/hermes/chat/route.ts: every provider the Model Gateway
// can route (OpenAI-wire upstreams). Google is stored-but-unrouted.
const WIRED_PROVIDERS = new Set(["deepseek", "openai", "anthropic", "openrouter"]);

async function loadPersonalModelOptions(
  identity: Awaited<ReturnType<typeof requireDashboardIdentity>>,
): Promise<ChatModelOption[]> {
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

// The worker's six-hourly probe writes health rows; only reauthorization needs
// a banner (unreachable/disconnected have their own surfaces on /connections).
async function loadHealthAlerts(): Promise<ConnectionHealthAlert[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("personal_connection_health")
    .select("id,account_id,checked_at")
    .eq("health", "reauthorize_required")
    .order("checked_at", { ascending: false })
    .limit(3);
  return (data ?? []).map((row) => ({
    id: String(row.id),
    accountId: String(row.account_id),
    checkedAt: String(row.checked_at),
  }));
}

export default async function HomePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await connection();
  const params = await searchParams;

  if (previewMode) {
    // Conversations normally come over the runtime bridge, which is loopback on
    // the deploy host and unreachable from a laptop. Serve fixtures instead so
    // the populated chat UI is reviewable locally.
    const identity = await requireDashboardIdentity();
    const personalRuntime = await getPersonalRuntimeState(identity);
    const personalAvailable = personalRuntime?.status === "ready";
    const workspaceMode = params.workspace === "personal" ? "personal" : "company";
    if (workspaceMode === "personal" && !personalAvailable) redirect("/my-saad");
    return (
      <div className="chat-hub-page">
        <ChatHub
          deliveredProjects={workspaceMode === "personal" ? await listDeliveredProjects(identity) : []}
          firstName={firstNameOf(identity.displayName)}
          initialConversationId={randomUUID()}
          initialConversations={previewConversations(workspaceMode)}
          key={workspaceMode}
          modelOptions={CHAT_COMPANY_MODELS}
          recoveryPrincipal={chatRecoveryPrincipal(identity)}
          surfaceLabel={workspaceMode === "personal" ? "My Saad" : "Ask Stack"}
          workspaceMode={workspaceMode}
        />
      </div>
    );
  }

  if (!hasSupabaseConfig) {
    return (
      <div className="chat-hub-page">
        <ChatHub
          deliveredProjects={[]}
          firstName="Preview"
          initialConversationId={randomUUID()}
          initialConversations={[]}
          key="company"
          modelOptions={CHAT_COMPANY_MODELS}
          recoveryPrincipal="preview-local"
          surfaceLabel="Ask Stack"
          workspaceMode="company"
        />
      </div>
    );
  }
  const identity = await requireDashboardIdentity();
  const workspaceMode = params.workspace === "personal" ? "personal" : "company";
  const supabase = await createClient();
  // Everything below depends only on identity, so it all starts at once: the
  // runtime-state check, the target lookup, and the deliveries query used to
  // run as three sequential awaits before the first byte of UI. The target
  // promise is observed immediately so a personal-runtime redirect (which
  // abandons it) can't surface an unhandled rejection.
  const targetPromise = resolveAuthorizedRuntimeTarget(identity, workspaceMode);
  targetPromise.catch(() => {});
  // Deliveries land in My Saad only. Ask Stack is the shared company brain —
  // a private thing someone handed you does not belong in that list, even
  // though you can share *out of* either workspace. Skipping the query
  // entirely (rather than filtering after) keeps the intent legible.
  const deliveredProjectsPromise = workspaceMode === "personal"
    ? listDeliveredProjects(identity)
    : Promise.resolve([]);
  deliveredProjectsPromise.catch(() => {});
  const personalModelsPromise = workspaceMode === "personal"
    ? loadPersonalModelOptions(identity)
    : Promise.resolve([]);
  personalModelsPromise.catch(() => {});
  const healthAlertsPromise = loadHealthAlerts();
  healthAlertsPromise.catch(() => {});
  const personalSetupPromise = workspaceMode === "personal"
    ? readPersonalAgentSetup(supabase, identity.userId)
    : Promise.resolve(null);
  personalSetupPromise.catch(() => {});
  const personalRuntime = await getPersonalRuntimeState(identity);
  const personalAvailable = personalRuntime?.status === "ready";
  if (workspaceMode === "personal" && !personalAvailable) redirect("/my-saad");
  const target = await targetPromise;
  const [listedConversations, deliveredProjects, healthAlerts, personalModels, personalSetup] = await Promise.all([
    listRuntimeConversations({ identity, target, workspaceMode }),
    deliveredProjectsPromise,
    healthAlertsPromise,
    personalModelsPromise,
    personalSetupPromise,
  ]);
  // Slack-born threads get their "Open in Slack" permalink attached here, in
  // one batch query over the owner's own deliveries.
  const slackIds = listedConversations
    .filter((conversation) => conversation.source === "slack")
    .map((conversation) => conversation.conversationId);
  const slackLinks = slackIds.length > 0 ? await slackThreadLinks(identity, slackIds) : new Map<string, string>();
  const conversations = listedConversations.map((conversation) => {
    const link = slackLinks.get(conversation.conversationId);
    return link ? { ...conversation, slackLink: link } : conversation;
  });

  // A ?conversation= link (a reload, a bookmark, "send me the link") should open
  // that conversation. Validate the shape before handing it to the client; an id
  // that isn't in the list falls through to a fresh chat there.
  const requestedConversation =
    typeof params.conversation === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(params.conversation)
      ? params.conversation
      : undefined;

  // ?prefill= ("Ask Stack about this" from the Knowledge Library) seeds the
  // composer draft for the fresh conversation. Trimmed and capped; the person
  // still reviews and sends it themselves.
  const prefill =
    typeof params.prefill === "string" && params.prefill.trim().length > 0
      ? params.prefill.trim().slice(0, 500)
      : undefined;

  return (
    // Flex column so the usage card and banner take their own height and the
    // chat keeps the rest — .chat-hub is height:100% of its slot, so without
    // this an always-present sibling would push the composer off-screen.
    <div className="chat-hub-page" style={{ display: "flex", flexDirection: "column" }}>
      <ConnectionHealthBanner alerts={healthAlerts} />
      {workspaceMode === "personal" ? <OnboardingChecklist /> : null}
      <div style={{ flex: 1, minHeight: 0 }}>
        <ChatHub
          deliveredProjects={deliveredProjects}
          firstName={firstNameOf(identity.displayName)}
          initialConversationId={randomUUID()}
          initialDraft={prefill}
          initialSelectedConversationId={requestedConversation}
          initialConversations={conversations}
          key={workspaceMode}
          modelOptions={workspaceMode === "personal" ? [...CHAT_COMPANY_MODELS, ...personalModels] : CHAT_COMPANY_MODELS}
          recoveryPrincipal={chatRecoveryPrincipal(identity)}
          surfaceLabel={workspaceMode === "personal" ? personalAgentName(personalSetup) : "Ask Stack"}
          workspaceMode={workspaceMode}
        />
      </div>
    </div>
  );
}
