import "server-only";
import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { previewMode, previewVariant } from "@/lib/hermes/preview";
import {
  previewCompanyProjects,
  previewDeliveredProjects,
  previewSharedProject,
} from "@/lib/hermes/preview-fixtures";
import { createClient } from "@/lib/supabase/server";

// Read paths for shared projects. Two delivery channels, by audience:
//
//   named recipient  -> the recipient's My Saad chat list (listDeliveredProjects)
//   whole company    -> the Office pool                   (listCompanyProjects)
//
// Delivery is computed here rather than stored. A named share aimed at someone
// who has not created a My Saad simply is not queried yet; the grant waits and
// becomes visible the moment they finish setup. No queue to get stuck.
//
// Every query below relies on RLS (private.can_view_shared_project) for
// authorization. The filters are for relevance, not for security.

export type SharedProjectSummary = {
  id: string;
  messageCount: number;
  ownerLabel: string;
  redactionApplied: boolean;
  sensitiveDataDetected: boolean;
  sharedAt: string;
  sourceWorkspaceMode: "company" | "personal";
  title: string;
  /** Delivered (named) shares only: when this recipient first opened it.
   *  Null means unopened — the chat rail's unread-dot signal (phase 2). */
  viewedAt?: string | null;
};

export type SharedProjectMessage = {
  content: string;
  id: string;
  role: "assistant" | "user";
};

export type SharedProjectDetail = SharedProjectSummary & {
  messages: SharedProjectMessage[];
};

type ProjectRow = {
  created_at: string;
  id: string;
  message_count: number;
  owner_label: string;
  owner_user_id: string;
  redaction_applied: boolean;
  sensitive_data_detected: boolean;
  source_workspace_mode: string;
  title: string;
  updated_at: string;
};

function toSummary(row: ProjectRow): SharedProjectSummary {
  return {
    id: row.id,
    messageCount: Number(row.message_count ?? 0),
    ownerLabel: String(row.owner_label || "A teammate"),
    redactionApplied: Boolean(row.redaction_applied),
    sensitiveDataDetected: Boolean(row.sensitive_data_detected),
    sharedAt: String(row.updated_at || row.created_at),
    sourceWorkspaceMode: row.source_workspace_mode === "personal" ? "personal" : "company",
    title: String(row.title),
  };
}

const PROJECT_COLUMNS =
  "id,owner_user_id,owner_label,title,message_count,source_workspace_mode,sensitive_data_detected,redaction_applied,created_at,updated_at";

/** Projects a named recipient was given. These land in their My Saad chat list. */
export async function listDeliveredProjects(
  identity: DashboardIdentity,
): Promise<SharedProjectSummary[]> {
  if (previewMode) return previewDeliveredProjects(await previewVariant());

  const supabase = await createClient();
  const { data: grants, error: grantError } = await supabase
    .from("shared_project_grants")
    .select("shared_project_id,viewed_at")
    .eq("grantee_type", "user")
    .eq("grantee_user_id", identity.userId)
    .is("revoked_at", null);
  if (grantError || !grants?.length) return [];

  const { data, error } = await supabase
    .from("shared_projects")
    .select(PROJECT_COLUMNS)
    .in("id", grants.map((row) => row.shared_project_id))
    .order("updated_at", { ascending: false });
  if (error || !data) return [];

  const viewedByProject = new Map(
    grants.map((row) => [String(row.shared_project_id), row.viewed_at ? String(row.viewed_at) : null]),
  );
  return (data as ProjectRow[]).map((row) => ({
    ...toSummary(row),
    viewedAt: viewedByProject.get(row.id) ?? null,
  }));
}

/** Projects shared with the whole company. Browsable in Office, never pushed
 *  into anyone's sidebar — fifty people sharing four each would bury everyone. */
export async function listCompanyProjects(
  identity: DashboardIdentity,
): Promise<SharedProjectSummary[]> {
  if (previewMode) return previewCompanyProjects(await previewVariant());

  const supabase = await createClient();
  const { data: grants, error: grantError } = await supabase
    .from("shared_project_grants")
    .select("shared_project_id")
    .eq("grantee_type", "organization")
    .eq("grantee_organization_id", identity.organizationId)
    .is("revoked_at", null);
  if (grantError || !grants?.length) return [];

  const { data, error } = await supabase
    .from("shared_projects")
    .select(PROJECT_COLUMNS)
    .in("id", grants.map((row) => row.shared_project_id))
    .order("updated_at", { ascending: false })
    .limit(100);
  if (error || !data) return [];

  return (data as ProjectRow[]).map(toSummary);
}

/** One project with its transcript. RLS decides whether the caller sees it. */
export async function getSharedProject(projectId: string): Promise<SharedProjectDetail | null> {
  if (previewMode) return previewSharedProject(projectId);

  const supabase = await createClient();
  const { data: project, error } = await supabase
    .from("shared_projects")
    .select(PROJECT_COLUMNS)
    .eq("id", projectId)
    .maybeSingle();
  if (error) throw new Error("This shared project could not be loaded. Try again.");
  if (!project) return null;

  const { data: messages, error: messagesError } = await supabase
    .from("shared_project_messages")
    .select("position,role,content")
    .eq("shared_project_id", projectId)
    .order("position");
  if (messagesError) throw new Error("The shared transcript could not be loaded. Try again.");

  return {
    ...toSummary(project as ProjectRow),
    messages: (messages ?? []).map((row) => ({
      content: String(row.content),
      id: `${projectId}-${row.position}`,
      role: row.role === "assistant" ? "assistant" as const : "user" as const,
    })),
  };
}
