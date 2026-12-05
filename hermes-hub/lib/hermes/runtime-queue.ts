import { cache } from "react";
import type { ChatUiPart } from "./chat-ui-parts";
import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { normalizePersonalTools } from "@/lib/hermes/personal-tools";
import { previewMode, previewVariant } from "@/lib/hermes/preview";
import { previewRuntimeState } from "@/lib/hermes/preview-fixtures";
import { createClient } from "@/lib/supabase/server";

export class RuntimeQueueError extends Error {
  constructor(message: string, public readonly status = 502) {
    super(message);
    this.name = "RuntimeQueueError";
  }
}

export type RuntimeWorkspaceMode = "company" | "personal";

export type RuntimeWorkspace = {
  displayName: string;
  isDefault: boolean;
  mode: RuntimeWorkspaceMode;
};

// "telegram" is produced once /api/hermes/conversations classifies sessions the
// Telegram platform created; until then it is a forward-compatible union seat
// for the rail's origin badge.
export type ConversationSource = "dashboard" | "slack" | "agent" | "agent-setup" | "telegram" | "office";

export type RuntimeConversationSummary = {
  conversationId: string;
  messageCount: number;
  source: ConversationSource;
  /** Set when source is "agent" or "office": which agent this conversation belongs to. */
  sourceAgentId?: string;
  /** Permalink to the original Slack thread, when source is "slack". */
  slackLink?: string;
  title: string;
  updatedAt: string;
  workspaceMode: RuntimeWorkspaceMode;
};

export type RuntimeConversationMessage = {
  uiParts?: ChatUiPart[];
  content: string;
  id: string;
  role: "assistant" | "user";
};

export async function getRuntimeWorkspaces(identity: DashboardIdentity): Promise<RuntimeWorkspace[]> {
  if (previewMode) {
    const runtime = previewRuntimeState(await previewVariant());
    return [
      { displayName: "Ask Stack", isDefault: true, mode: "company" },
      ...(runtime?.status === "ready"
        ? [{ displayName: "My Saad", isDefault: false, mode: "personal" as const }]
        : []),
    ];
  }

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("runtime_workspace_access")
    .select("workspace_mode,display_name,is_default")
    .eq("organization_id", identity.organizationId)
    .eq("enabled", true)
    .order("is_default", { ascending: false });

  if (error) throw new RuntimeQueueError("Saad workspace access is unavailable.");
  return (data ?? []).flatMap((row) => {
    if (row.workspace_mode !== "company" && row.workspace_mode !== "personal") return [];
    return [{
      displayName: String(row.display_name),
      isDefault: Boolean(row.is_default),
      mode: row.workspace_mode,
    }];
  });
}

// cache(): asked by the hub layout on every navigation and again by several
// pages in the same request. The identity object itself is request-cached, so
// its reference is a stable cache key here.
export const getPersonalRuntimeState = cache(async (identity: DashboardIdentity) => {
  if (previewMode) return previewRuntimeState(await previewVariant());

  const supabase = await createClient();
  // Scope by user, not just organization. Everyone shares one org here, so an
  // org-only filter relies entirely on RLS returning exactly one row — and the
  // moment a caller can see a second (a worker identity, a second runtime),
  // maybeSingle() throws and this cache backs the hub layout, so the whole site
  // 500s. "My runtime" is a user-level question; ask it that way.
  const [setupResult, requestResult] = await Promise.all([
    supabase
      .from("personal_agent_setups")
      .select("status,requested_tools")
      .eq("organization_id", identity.organizationId)
      .eq("user_id", identity.userId)
      .maybeSingle(),
    supabase
      .from("runtime_provisioning_requests")
      .select("status,attempt_count,error_code,failure_detail")
      .eq("organization_id", identity.organizationId)
      .eq("user_id", identity.userId)
      .eq("workspace_mode", "personal")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);

  if (setupResult.error || requestResult.error) {
    throw new RuntimeQueueError("Your personal Saad status is unavailable.");
  }
  return setupResult.data ? {
    attemptCount: Number(requestResult.data?.attempt_count ?? 0),
    errorCode: requestResult.data?.error_code ? String(requestResult.data.error_code) : null,
    failureDetail: requestResult.data?.failure_detail ? String(requestResult.data.failure_detail) : null,
    provisioningStatus: requestResult.data?.status ? String(requestResult.data.status) : null,
    requestedTools: normalizePersonalTools(setupResult.data.requested_tools) ?? [],
    status: String(setupResult.data.status),
  } : null;
});
