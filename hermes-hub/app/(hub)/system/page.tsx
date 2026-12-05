import { ShieldCheck } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { BookOpen } from "lucide-react";
import { WorkspacePageHeader } from "@/components/workspace-page";
import { SystemStatusBoard } from "@/components/system-status";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";

export default async function SystemPage() {
  await connection();
  const identity = await requireDashboardIdentity();
  // Admin-only surface. Non-admins get a 404 so the page is never advertised.
  if (identity.role !== "admin" && identity.role !== "security_admin") notFound();

  return (
    <div className="page workspace-page">
      <WorkspacePageHeader
        eyebrow="Operations"
        title="System health"
        description="See what’s healthy and what needs a closer look."
        actions={<><Link className="secondary-button" href="/system/architecture"><BookOpen size={14} /> Architecture</Link><span className="status-pill"><ShieldCheck size={13} /> Admin only</span></>}
      />
      <SystemStatusBoard />
    </div>
  );
}
