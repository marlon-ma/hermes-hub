import { WorkspacePageHeader } from "@/components/workspace-page";
import styles from "@/components/manage-workspace.module.css";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { connection } from "next/server";
import { BreakGlassRequestForm } from "@/components/break-glass-request-form";
import { PrivacyAccessList, type PrivacyAccessRequest } from "@/components/privacy-access-list";
import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { previewMode } from "@/lib/hermes/preview";
import { previewPrivacyRequests } from "@/lib/hermes/preview-fixtures";
import { createClient } from "@/lib/supabase/server";

async function loadApprovals(identity: DashboardIdentity) {
  const supabase = await createClient();
  const requests = () => supabase.from("privacy_access_requests")
    .select("id,workspace_mode,requested_scopes,reason,ticket_reference,status,expires_at,created_at")
    .eq("organization_id", identity.organizationId).eq("subject_user_id", identity.userId);
  const [active, history] = await Promise.all([
    requests().in("status", ["pending", "approved"]).order("created_at", { ascending: false }),
    requests().in("status", ["denied", "revoked", "expired"]).order("created_at", { ascending: false }).limit(50),
  ]);
  if (active.error || history.error) throw new Error("Access requests could not be loaded. Please try again.");
  return { privacy: [...(active.data ?? []), ...(history.data ?? [])] as PrivacyAccessRequest[] };
}

export default async function AccessRequestsPage() {
  await connection();
  const identity = await requireDashboardIdentity();
  const { privacy } = previewMode
    ? { privacy: previewPrivacyRequests() }
    : await loadApprovals(identity);

  return (
    <div className={`page ${styles.page}`}>
      <Link className={styles.backLink} href="/settings?section=privacy"><ArrowLeft size={14} /> Privacy &amp; data</Link>
      <WorkspacePageHeader
        eyebrow="Settings"
        title="Access requests"
        description="Review temporary access to your private workspace and revoke it when it is no longer needed."
      />
      <PrivacyAccessList initialRequests={privacy} preview={previewMode} />
      {/* Filing an emergency-access request is a security_admin action. The
          route authorizes server-side regardless; this only decides who sees
          the form. */}
      {identity.role === "security_admin" && !previewMode ? <BreakGlassRequestForm /> : null}
    </div>
  );
}
