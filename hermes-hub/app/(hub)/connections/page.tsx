import { WorkspacePageHeader } from "@/components/workspace-page";
import { MessageSquareText } from "lucide-react";
import { ManagementTabs } from "@/components/management-tabs";
import styles from "@/components/manage-workspace.module.css";
import { connection } from "next/server";
import { ComposioConnectionsWorkspace } from "@/components/composio/workspace";
import { ModelSponsorshipSettings } from "@/components/model-sponsorship-settings";
import { ModelUsageStrip } from "@/components/model-usage-strip";
import { PersonalSlackConnection } from "@/components/personal-slack-connection";
import { UsageInsightsCard } from "@/components/usage-insights-card";
import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { getPersonalSlackState, personalSlackConfig } from "@/lib/hermes/personal-slack";
import type { PersonalSlackState } from "@/lib/hermes/personal-slack";
import { previewMode, previewVariant } from "@/lib/hermes/preview";
import { previewRuntimeState } from "@/lib/hermes/preview-fixtures";
import { createClient } from "@/lib/supabase/server";

// Apps, model usage, and Slack messaging have distinct sections. Slack messaging
// is the DM entrance to the runtime; the Slack app provides channel actions.
//
// The Google Workspace / PAT / hosted-MCP connectors that used to live here
// were removed once Composio covered the same ground; Slack stayed because it
// is the DM entrance to the runtime, not an app the agent acts in.
//
// That leaves Slack in both sections meaning two different things — identity
// (openid/profile/email, no message access) above, and the Composio Slack
// toolkit below. Each section's caption is what keeps that from reading as a
// duplicate; don't drop them.
type ConnectionsData = {
  companyModel: { defaultModel: string; displayName: string; provider: string; status: string } | null;
  personalConnections: { accountHint: string | null; defaultModel: string | null; id: string; provider: string }[];
  personalRuntimeReady: boolean;
  policy: {
    companyWorkspacePersonalOverride: boolean;
    personalWorkspaceCompanySponsorship: boolean;
    personalWorkspacePersonalOverride: boolean;
  };
  preferences: {
    modelSource: "company" | "personal";
    personalConnectionId: string | null;
    workspaceMode: "company" | "personal";
  }[];
  slackConfigured: boolean;
  slackConnection: PersonalSlackState;
};

async function loadConnections(identity: DashboardIdentity): Promise<ConnectionsData> {
  const supabase = await createClient();
  const [companyResult, policyResult, preferencesResult, personalResult, setupResult, slackConnection] = await Promise.all([
    supabase.from("organization_model_connections").select("display_name,provider,default_model,status").eq("organization_id", identity.organizationId).eq("status", "connected").limit(1).maybeSingle(),
    supabase.from("organization_model_policies").select("company_workspace_personal_override,personal_workspace_company_sponsorship,personal_workspace_personal_override").eq("organization_id", identity.organizationId).single(),
    supabase.from("workspace_model_preferences").select("workspace_mode,model_source,personal_model_connection_id").eq("organization_id", identity.organizationId).order("workspace_mode"),
    supabase.from("model_connections").select("id,provider,account_hint,default_model").eq("organization_id", identity.organizationId).eq("status", "connected").order("created_at"),
    supabase.from("personal_agent_setups").select("status").eq("organization_id", identity.organizationId).maybeSingle(),
    getPersonalSlackState(identity),
  ]);

  return {
    companyModel: companyResult.data ? {
      defaultModel: companyResult.data.default_model,
      displayName: companyResult.data.display_name,
      provider: companyResult.data.provider,
      status: companyResult.data.status,
    } : null,
    personalConnections: (personalResult.data ?? []).map((row) => ({
      accountHint: row.account_hint,
      defaultModel: row.default_model,
      id: row.id,
      provider: row.provider,
    })),
    personalRuntimeReady: setupResult.data?.status === "ready",
    policy: policyResult.data ? {
      companyWorkspacePersonalOverride: policyResult.data.company_workspace_personal_override,
      personalWorkspaceCompanySponsorship: policyResult.data.personal_workspace_company_sponsorship,
      personalWorkspacePersonalOverride: policyResult.data.personal_workspace_personal_override,
    } : {
      companyWorkspacePersonalOverride: false,
      personalWorkspaceCompanySponsorship: true,
      personalWorkspacePersonalOverride: true,
    },
    preferences: (preferencesResult.data ?? []).flatMap((row) =>
      row.workspace_mode === "company" || row.workspace_mode === "personal" ? [{
        modelSource: row.model_source === "personal" ? "personal" as const : "company" as const,
        personalConnectionId: row.personal_model_connection_id,
        workspaceMode: row.workspace_mode,
      }] : [],
    ),
    slackConfigured: personalSlackConfig().configured,
    slackConnection,
  };
}

async function previewConnections(): Promise<ConnectionsData> {
  const runtime = previewRuntimeState(await previewVariant());
  const ready = runtime?.status === "ready";
  return {
    companyModel: { defaultModel: "claude-opus-5", displayName: "Stack Anthropic", provider: "anthropic", status: "connected" },
    personalConnections: ready
      ? [{ accountHint: "sk-…4f2a", defaultModel: "claude-sonnet-5", id: "33333333-3333-4333-8333-333333333333", provider: "anthropic" }]
      : [],
    personalRuntimeReady: ready,
    policy: {
      companyWorkspacePersonalOverride: false,
      personalWorkspaceCompanySponsorship: true,
      personalWorkspacePersonalOverride: true,
    },
    preferences: [
      { modelSource: "company", personalConnectionId: null, workspaceMode: "company" },
      { modelSource: ready ? "personal" : "company", personalConnectionId: ready ? "33333333-3333-4333-8333-333333333333" : null, workspaceMode: "personal" },
    ],
    slackConfigured: true,
    slackConnection: ready
      ? {
          connected: true,
          displayName: "@marlon",
          homeChannelId: "C0SAAD",
          homeChannelName: "saad-marlon-preview",
          teamId: "T0STACK",
          teamName: "Stack",
          userId: "U0MARLON",
        }
      : {
          connected: false,
          displayName: null,
          homeChannelId: null,
          homeChannelName: null,
          teamId: null,
          teamName: null,
          userId: null,
        },
  };
}

export default async function ConnectionsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await connection();
  const identity = await requireDashboardIdentity();
  const [params, data] = await Promise.all([
    searchParams,
    previewMode ? previewConnections() : loadConnections(identity),
  ]);
  const connectionError = typeof params.connectionError === "string" ? params.connectionError : null;
  const slackError = typeof params.slackError === "string" ? params.slackError : null;
  const connectionSuccess = typeof params.connectionSuccess === "string" ? params.connectionSuccess : null;
  const composioError =
    connectionError === "composio_state" || connectionError === "composio_callback"
      ? connectionError
      : null;

  return (
    <div className={`page ${styles.page} ${styles.connections}`}>
      <WorkspacePageHeader
        eyebrow="Your workspace, connected"
        title="Connections"
        description="Bring your tools to Saad. Keep access, models, and messaging in one place."
      />

      <ManagementTabs label="Connection settings" sections={[
        { id: "apps", label: "Apps", content: (
      <section id="apps" className={styles.stack} aria-label="Connected apps">
        <ComposioConnectionsWorkspace
          initialComposioError={composioError}
          initialComposioSuccess={connectionSuccess === "composio"}
          personalRuntimeReady={data.personalRuntimeReady}
        />
      </section>

        ) },
        { id: "models", label: "Models & usage", content: (
      <section id="models" aria-label="Models & usage" className={styles.stack}>
        <ModelSponsorshipSettings
          companyModel={data.companyModel}
          initialPreferences={data.preferences}
          personalConnections={data.personalConnections}
          policy={data.policy}
        />
        <ModelUsageStrip scope="user" />
        <UsageInsightsCard collapsible scope="user" />
      </section>

        ) },
        { id: "messaging", label: "Slack messaging", content: (
      <section id="messaging" aria-label="Slack messaging" className={styles.stack}>
        <PersonalSlackConnection
          configured={data.slackConfigured}
          initialError={slackError}
          initialState={data.slackConnection}
          personalRuntimeReady={data.personalRuntimeReady}
        />
        <p className="connection-privacy-note">
          <MessageSquareText aria-hidden="true" size={14} />
          This is the DM entrance to your personal Saad. To let Saad read or post in channels, connect the Slack app under Apps.
        </p>
      </section>
        ) },
      ]} />
    </div>
  );
}
