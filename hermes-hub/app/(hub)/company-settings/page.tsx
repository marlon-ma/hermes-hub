import { WorkspacePageHeader } from "@/components/workspace-page";
import styles from "@/components/manage-workspace.module.css";
import Link from "next/link";
import { connection } from "next/server";
import { notFound } from "next/navigation";
import { ArrowLeft, LockKeyhole } from "lucide-react";
import { CompanyBrainSettings } from "@/components/company-brain-settings";
import { OrgUsageRollup } from "@/components/org-usage-rollup";
import { PeoplePanel, type PersonRow } from "@/components/people-panel";
import { UsageInsightsCard } from "@/components/usage-insights-card";
import { PageRefreshButton } from "@/components/page-refresh-button";
import { requireCompanyBrainOperator } from "@/lib/hermes/company-brain-access";
import { DashboardAuthError } from "@/lib/hermes/dashboard-identity";
import { getCompanyBrainSettings } from "@/lib/hermes/company-brain-settings";
import { createClient } from "@/lib/supabase/server";
import { previewMode } from "@/lib/hermes/preview";
import { Panel, Pill, SectionHeader, Stack } from "@/components/ui";

async function loadPeople(organizationId: string): Promise<PersonRow[]> {
  if (previewMode) return [];
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("list_company_people", {
    target_organization_id: organizationId,
  });
  if (error) throw new Error("Company memberships could not be loaded.");
  return (data ?? []).map((row: Record<string, unknown>) => ({
    userId: String(row.user_id),
    email: String(row.email ?? ""),
    role: String(row.role ?? "employee"),
    membershipStatus: String(row.membership_status ?? "active"),
    runtimeStatus: (row.runtime_status as string | null) ?? null,
    offboardingStatus: (row.offboarding_status as string | null) ?? null,
    offboardingCurrentStep: (row.offboarding_current_step as string | null) ?? null,
    offboardingErrorCode: (row.offboarding_error_code as string | null) ?? null,
    archiveExpiresAt: (row.archive_expires_at as string | null) ?? null,
  }));
}

export default async function CompanySettingsPage() {
  await connection();
  let identity;
  try {
    identity = await requireCompanyBrainOperator();
  } catch (error) {
    if (error instanceof DashboardAuthError && error.status === 403) notFound();
    throw error;
  }
  const [settings, people] = await Promise.all([
    getCompanyBrainSettings(identity),
    loadPeople(identity.organizationId).catch(() => null),
  ]);

  return (
    <div className={`page company-settings-page ${styles.page}`}>
      <Link className={styles.backLink} href="/settings?section=workspace"><ArrowLeft size={14} /> Workspace settings</Link>
      <WorkspacePageHeader
        eyebrow="Shared workspace"
        title="Company Brain"
        description="Set the defaults, knowledge, and boundaries for your team’s Saad."
        actions={<Pill size="lg"><LockKeyhole size={13} /> Admin settings</Pill>}
      />
      <CompanyBrainSettings
        initialConfig={settings.config}
        initialIntegrations={settings.integrations}
        latestJob={settings.latestJob}
        modelConnection={settings.modelConnection}
        revision={settings.revision}
        peoplePanel={people ? <PeoplePanel people={people} /> : <Panel><Stack><SectionHeader title="People" style={{ margin: 0 }} /><p role="alert" className={styles.sectionCopy}>Company memberships could not be loaded.</p><div><PageRefreshButton /></div></Stack></Panel>}
        usagePanel={<div className={styles.stack}><OrgUsageRollup /><UsageInsightsCard scope="company" showCost={false} /></div>}
      />
    </div>
  );
}
