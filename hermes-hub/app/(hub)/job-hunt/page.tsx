import { notFound } from "next/navigation";
import { connection } from "next/server";
import { WorkspacePageHeader } from "@/components/workspace-page";
import { JobHuntWorkspace } from "@/components/job-hunt/workspace";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { canUseJobHunt } from "@/lib/hermes/job-hunt-access";
import { getJobHuntData } from "@/lib/hermes/job-hunt";

/**
 * Job Hunt: the autonomous application pipeline, seen from the outside.
 *
 * The six stages — discover, score, tailor, apply, follow up, report — run in
 * the owner's personal container on the Runtime Worker's cadence. This page is
 * where the person sets what it looks for and what it may send, then reads
 * back everything it did.
 */
export default async function JobHuntPage() {
  await connection();
  const identity = await requireDashboardIdentity();
  // Rolling out one account at a time: the feature submits applications in
  // someone's name, so it opens by invitation rather than to every login. The
  // allowlist's RLS gate is the real boundary; this keeps the page from
  // rendering an empty board for anyone it would refuse anyway.
  if (!(await canUseJobHunt(identity))) notFound();
  const initialData = await getJobHuntData(identity);

  return (
    <div className="page page-wide job-hunt-page workspace-page">
      <WorkspacePageHeader
        eyebrow="Career workspace"
        title="Job Hunt"
        description="Track applications, review results, and control what your agent can send."
      />

      <JobHuntWorkspace initialData={initialData} />
    </div>
  );
}
