import "server-only";
import { createHash } from "node:crypto";
import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { redactContent } from "@/lib/hermes/redaction";
import { createClient } from "@/lib/supabase/server";
import type { RuntimeWorkspaceMode } from "@/lib/hermes/runtime-queue";

export class CompanyLearningError extends Error {
  constructor(message: string, public readonly status = 502) {
    super(message);
    this.name = "CompanyLearningError";
  }
}

export async function submitCompanyLearningCandidate(input: {
  content: string;
  conversationId: string;
  credit: boolean;
  identity: DashboardIdentity;
  summary: string;
  title: string;
  workspaceMode: RuntimeWorkspaceMode;
}) {
  const supabase = await createClient();
  const { data: workspace, error: workspaceError } = await supabase
    .from("runtime_workspace_access")
    .select("runtime_id")
    .eq("organization_id", input.identity.organizationId)
    .eq("workspace_mode", input.workspaceMode)
    .eq("enabled", true)
    .maybeSingle();
  if (workspaceError || !workspace?.runtime_id) {
    throw new CompanyLearningError("This workspace is not available for publishing.", 403);
  }

  const identityHash = createHash("sha256")
    .update(`${input.identity.organizationId}:${input.identity.userId}`)
    .digest("hex")
    .slice(0, 20);
  const sessionId = `hub_${input.workspaceMode}_${identityHash.slice(0, 16)}_${input.conversationId.slice(0, 32)}`;
  const sanitized = redactContent(input.content);
  const { data, error } = await supabase
    .from("company_learning_candidates")
    .insert({
      organization_id: input.identity.organizationId,
      // `credit` is attribution consent: personal-workspace learnings crossing
      // the company boundary must not force deanonymization, so the release
      // composer reads this to decide named credit vs "a Stack teammate".
      redaction_summary: { automatic_replacements: sanitized.replacements, credit: input.credit },
      sanitized_content: sanitized.redacted,
      sensitive_data_detected: sanitized.replacements > 0,
      source_runtime_id: workspace.runtime_id,
      source_session_id: sessionId,
      source_workspace_mode: input.workspaceMode,
      submitted_by: input.identity.userId,
      summary: input.summary,
      title: input.title,
    })
    // sanitized_content comes back so the submitter sees exactly what was
    // stored — the server-side redaction is the enforcement backstop, and the
    // success state renders its truth, not the client preview's.
    .select("id,status,sensitive_data_detected,sanitized_content")
    .single();
  if (error || !data) throw new CompanyLearningError("This learning could not be submitted.");
  return { ...data, redaction_replacements: sanitized.replacements };
}
