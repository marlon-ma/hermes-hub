import "server-only";
import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import {
  DEFAULT_COMPANY_BRAIN_CONFIG,
  parseCompanyBrainConfig,
} from "@/lib/hermes/company-brain-config-schema";
import { createClient } from "@/lib/supabase/server";
import { runPrivateConnection } from "@/lib/hermes/connection-broker";

export type CompanyIntegration = {
  accessMode: "read_only" | "read_write";
  displayName: string;
  enabled: boolean;
  errorCode: string | null;
  lastCheckedAt: string | null;
  provider: "github" | "notion" | "intercom" | "remote_mcp";
  scopes: string[];
  status: "connected" | "needs_auth" | "disabled" | "error";
};

export async function getCompanyBrainSettings(identity: DashboardIdentity) {
  if (identity.userId === "local-preview-user") {
    return {
      config: structuredClone(DEFAULT_COMPANY_BRAIN_CONFIG),
      integrations: [
        { accessMode: "read_only" as const, displayName: "GitHub", enabled: false, errorCode: null, lastCheckedAt: null, provider: "github" as const, scopes: ["contents:read", "metadata:read"], status: "needs_auth" as const },
        { accessMode: "read_only" as const, displayName: "Intercom", enabled: true, errorCode: null, lastCheckedAt: null, provider: "intercom" as const, scopes: ["conversations:read"], status: "connected" as const },
        { accessMode: "read_only" as const, displayName: "Notion", enabled: false, errorCode: null, lastCheckedAt: null, provider: "notion" as const, scopes: ["content:read"], status: "needs_auth" as const },
      ],
      latestJob: null,
      modelConnection: { default_model: "gpt-5.4", display_name: "Stack managed", provider: "openai", status: "connected", updated_at: new Date(0).toISOString() },
      revision: null,
    };
  }

  const supabase = await createClient();
  const revisionQuery = supabase
    .from("company_brain_config_revisions")
    .select("id,revision,schema_version,config,status,change_summary,error_code,created_at,applied_at")
    .eq("organization_id", identity.organizationId)
    .order("revision", { ascending: false })
    .limit(1)
    .maybeSingle();
  const jobQuery = supabase
    .from("company_config_jobs")
    .select("id,status,operation,error_code,created_at,completed_at")
    .eq("organization_id", identity.organizationId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  const modelQuery = supabase
    .from("organization_model_connections")
    .select("display_name,provider,default_model,status,updated_at")
    .eq("organization_id", identity.organizationId)
    .limit(1)
    .maybeSingle();

  const [revisionResult, jobResult, modelResult, ...runtimeStates] = await Promise.all([
    revisionQuery,
    jobQuery,
    modelQuery,
    ...(["github", "notion", "intercom"] as const).map(async (provider) => {
      try {
        const result = await runPrivateConnection({ identity, kind: "company", operation: "status", provider, workspaceMode: "company" });
        return { provider, result };
      } catch {
        return { provider, result: {} as Record<string, unknown> };
      }
    }),
  ]);
  if (revisionResult.error || jobResult.error || modelResult.error) {
    throw new Error("Company Brain control plane is unavailable.");
  }

  const parsedConfig = parseCompanyBrainConfig(revisionResult.data?.config);
  const displayNames = { github: "GitHub", notion: "Notion", intercom: "Intercom" } as const;
  const scopes = { github: ["contents:read", "metadata:read"], notion: ["content:read"], intercom: ["conversations:read"] } as const;
  const integrations: CompanyIntegration[] = runtimeStates.map(({ provider, result }) => {
    const health = result.health;
    const connected = result.connected === true;
    return {
      accessMode: "read_only",
      displayName: displayNames[provider],
      enabled: result.enabled === true,
      errorCode: null,
      lastCheckedAt: typeof result.checked_at === "string" ? result.checked_at : null,
      provider,
      scopes: [...scopes[provider]],
      status: health === "disabled" ? "disabled" : connected ? "connected" : "needs_auth",
    };
  });

  return {
    config: parsedConfig ?? structuredClone(DEFAULT_COMPANY_BRAIN_CONFIG),
    integrations,
    latestJob: jobResult.data,
    modelConnection: modelResult.data,
    revision: revisionResult.data ? {
      appliedAt: revisionResult.data.applied_at,
      changeSummary: revisionResult.data.change_summary,
      createdAt: revisionResult.data.created_at,
      errorCode: revisionResult.data.error_code,
      id: revisionResult.data.id,
      number: Number(revisionResult.data.revision),
      schemaVersion: Number(revisionResult.data.schema_version),
      status: String(revisionResult.data.status),
    } : null,
  };
}
