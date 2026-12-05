import { notFound } from "next/navigation";
import { connection } from "next/server";
import { SupportConsole } from "@/components/support-console";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { chatRecoveryPrincipal } from "@/lib/hermes/chat-recovery-principal";
import { getCustomerSupportInbox } from "@/lib/intercom/customer-support";
import { previewMode } from "@/lib/hermes/preview";
import {
  clusterCases,
  previewClusters,
  type SupportCluster,
} from "@/lib/support-clusters";

export default async function SupportPage() {
  await connection();
  const identity = await requireDashboardIdentity();
  // The console surfaces Intercom customer records (names, message previews)
  // and can run read-only analysis against production systems. Redaction of the
  // analysis output is prompt-enforced only, so the inbox itself must not be
  // open to every employee. Gate to admins, matching /system; a dedicated
  // support role can widen this later.
  if (identity.role !== "admin" && identity.role !== "security_admin") notFound();

  let clusters: SupportCluster[] = [];
  let connected = false;
  let error: string | null = null;

  if (previewMode) {
    // Keep every theme represented while matching the live inbox's 50-case cap.
    clusters = previewClusters().map((cluster) => ({ ...cluster, cases: cluster.cases.slice(0, 10) }));
    connected = true;
  } else {
    try {
      const inbox = await getCustomerSupportInbox();
      clusters = clusterCases(inbox.cases);
      connected = inbox.connected;
    } catch (cause) {
      error = cause instanceof Error ? cause.message : "Intercom is unavailable.";
    }
  }

  return (
    <div className="page page-wide">
      <SupportConsole key={chatRecoveryPrincipal(identity)} clusters={clusters} connected={connected} error={error} recoveryPrincipal={chatRecoveryPrincipal(identity)} />
    </div>
  );
}
