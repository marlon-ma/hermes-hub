import { WorkspacePageHeader } from "@/components/workspace-page";
import styles from "@/components/manage-workspace.module.css";
import { connection } from "next/server";
import { BrowserWorkspace } from "@/components/browser-workspace";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { getBrowserControlData } from "@/lib/hermes/browser-control";

/**
 * Browser control for agents: sessions in the owner's Chrome or the isolated
 * Steel browser, per-agent policies, and action history. Reachable from the
 * Manage sidebar, the agent detail page's Browser button, and activity links.
 */
export default async function BrowserPage() {
  await connection();
  const identity = await requireDashboardIdentity();
  const initialData = await getBrowserControlData(identity);

  return (
    <div className={`page browser-page ${styles.page}`}>
      <WorkspacePageHeader
        eyebrow="Agent tools"
        title="Browser"
        description="Watch your agents browse, sign in when needed, and pick up where you left off."
      />

      <BrowserWorkspace initialData={initialData} />
    </div>
  );
}
