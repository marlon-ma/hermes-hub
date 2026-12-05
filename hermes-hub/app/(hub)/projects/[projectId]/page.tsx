import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { SaadMascot } from "@/components/saad-mascot";
import { SharedProjectView } from "@/components/shared-project-view";
import { WorkspacePageHeader } from "@/components/workspace-page";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { formatDate } from "@/lib/i18n";
import { previewMode } from "@/lib/hermes/preview";
import { getSharedProject } from "@/lib/hermes/shared-projects";
import { createClient } from "@/lib/supabase/server";

/** Full-page view of a shared project, reached from the Office pool. Named
 *  deliveries are read inside the My Saad chat list instead; this exists so a
 *  company-wide project has somewhere to live and something to link to. */
export default async function SharedProjectPage({
  params,
}: {
  params: Promise<{ projectId: string }>;
}) {
  await connection();
  await requireDashboardIdentity();
  const { projectId } = await params;
  const project = await getSharedProject(projectId);
  // RLS already decided this. To a stranger, a project they cannot see is
  // indistinguishable from one that does not exist — which is the correct
  // thing to leak. A recipient whose access was REVOKED is different: they
  // knew the project existed, so they get a tombstone (phase 2), never the
  // content again and never a gaslighting 404.
  if (!project) {
    if (!previewMode) {
      const supabase = await createClient();
      const { data: tombstone, error: tombstoneError } = await supabase
        .rpc("get_revoked_delivery", { target_project_id: projectId })
        .maybeSingle<{ title: string; owner_label: string; revoked_at: string }>();
      if (tombstoneError) throw new Error("This share's availability could not be checked. Try again.");
      if (tombstone) {
        return (
          <div className="page workspace-page">
            <WorkspacePageHeader eyebrow="Shared project" title="This share is no longer available" />
            <div className="panel workspace-panel project-tombstone">
              <SaadMascot state="resting" size="compact" />
              <h2>This share was revoked by {tombstone.owner_label}</h2>
              <p>
                &ldquo;{tombstone.title}&rdquo; was shared with you and then withdrawn
                {tombstone.revoked_at ? ` on ${formatDate(tombstone.revoked_at)}` : ""}. Your
                copy is gone; anything you already continued into your own Saad remains yours.
              </p>
              <Link className="ghost-button" href="/home?workspace=personal">
                <ArrowLeft aria-hidden="true" size={15} /> Back to My Saad
              </Link>
            </div>
          </div>
        );
      }
    }
    notFound();
  }

  return (
    <div className="page workspace-page">
      <Link className="ghost-button project-back" href="/office">
        <ArrowLeft aria-hidden="true" size={15} /> Office
      </Link>
      <SharedProjectView key={project.id} project={project} standalone />
    </div>
  );
}
