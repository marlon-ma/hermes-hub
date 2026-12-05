import { WorkspacePageHeader } from "@/components/workspace-page";
import styles from "@/components/manage-workspace.module.css";
import { BookOpenCheck } from "lucide-react";
import Link from "next/link";
import { ManagementTabs } from "@/components/management-tabs";
import { StatTiles } from "@/components/ui";
import { LearningInbox } from "@/components/learning-inbox";
import { connection } from "next/server";
import {
  BrainReleasePanel,
  type ReleaseEvaluationView,
} from "@/components/brain-release-panel";
import { BrainStaleQueue } from "@/components/brain-stale-queue";
import {
  type LearningCandidateView,
  type LearningReview,
} from "@/components/learning-review-drawer";
import {
  allEvergreen,
  staleQueue,
  type StaleQueueRow,
} from "@/lib/hermes/brain-freshness";
import { canManageCompanyBrain } from "@/lib/hermes/company-brain-access";
import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { previewMode } from "@/lib/hermes/preview";
import { previewLearning } from "@/lib/hermes/preview-fixtures";
import { createClient } from "@/lib/supabase/server";

type ReleaseRow = { id: string; version: number; title: string; status: string };

type StaleQueueData = {
  releaseId: string;
  rows: StaleQueueRow[];
  itemIdsByCandidate: Record<string, string>;
} | null;

type LearningPageData = {
  candidates: LearningCandidateView[];
  reviewsByCandidate: Map<string, LearningReview[]>;
  isOperator: boolean;
  releases: ReleaseRow[];
  evaluations: Record<string, ReleaseEvaluationView>;
  stale: StaleQueueData;
};

function redactionCount(summary: unknown): number {
  if (summary && typeof summary === "object" && "automatic_replacements" in summary) {
    const value = (summary as { automatic_replacements?: unknown }).automatic_replacements;
    return typeof value === "number" && value > 0 ? value : 0;
  }
  return 0;
}

async function loadLearning(identity: DashboardIdentity): Promise<LearningPageData> {
  const supabase = await createClient();
  // Unify on the Company Brain operator capability rather than membership.role:
  // the two can disagree, and the review route authorizes on the capability.
  const [isOperator, candidatesResult, releasesResult, evaluationsResult] = await Promise.all([
    canManageCompanyBrain(identity),
    supabase
      .from("company_learning_candidates")
      .select(
        "id,title,summary,status,sensitive_data_detected,redaction_summary,sanitized_content,source_workspace_mode,source_channel,submitted_by,review_note,created_at",
      )
      .eq("organization_id", identity.organizationId)
      .order("created_at", { ascending: false })
      .limit(40),
    supabase
      .from("company_brain_releases")
      .select("id,version,title,status,manifest,approved_at,activated_at,created_at")
      .eq("organization_id", identity.organizationId)
      .order("version", { ascending: false })
      .limit(12),
    supabase
      .from("company_shadow_evaluations")
      .select("release_id,suite_version,status,report,created_at")
      .eq("organization_id", identity.organizationId)
      .order("created_at", { ascending: false })
      .limit(36),
  ]);

  if (candidatesResult.error || releasesResult.error || evaluationsResult.error) {
    throw new Error("The review inbox could not be loaded. Please try again.");
  }

  const rows = candidatesResult.data ?? [];
  const candidates: LearningCandidateView[] = rows.map((row) => ({
    id: row.id,
    title: row.title,
    summary: row.summary,
    status: row.status,
    sensitiveDataDetected: Boolean(row.sensitive_data_detected),
    redactionReplacements: redactionCount(row.redaction_summary),
    sanitizedContent: row.sanitized_content ?? "",
    sourceWorkspaceMode: row.source_workspace_mode === "personal" ? "personal" : "company",
    sourceChannel: row.source_channel === "bootstrap" ? "bootstrap" : "dialog",
    reviewNote: row.review_note ?? null,
    createdAt: row.created_at,
    submittedByYou: row.submitted_by === identity.userId,
  }));

  // Review history for the candidates in view. RLS lets the submitter and
  // operators read these rows; the map keeps each candidate's timeline together.
  const reviewsByCandidate = new Map<string, LearningReview[]>();
  const candidateIds = candidates.map((candidate) => candidate.id);
  if (candidateIds.length > 0) {
    const { data: reviews } = await supabase
      .from("company_learning_reviews")
      .select("candidate_id,from_status,to_status,note,actor_user_id,created_at")
      .in("candidate_id", candidateIds)
      .order("created_at", { ascending: true });
    for (const review of reviews ?? []) {
      const bucket = reviewsByCandidate.get(review.candidate_id) ?? [];
      bucket.push({
        fromStatus: review.from_status,
        toStatus: review.to_status,
        note: review.note,
        createdAt: review.created_at,
        byYou: review.actor_user_id === identity.userId,
      });
      reviewsByCandidate.set(review.candidate_id, bucket);
    }
  }

  // Latest shadow-evaluation outcome per release, for the eval chips.
  const evaluations: Record<string, ReleaseEvaluationView> = {};
  for (const row of evaluationsResult.data ?? []) {
    if (evaluations[row.release_id]) continue; // newest wins (ordered desc)
    const report = (row.report ?? {}) as { skip_reason?: unknown };
    if (row.suite_version === "skip") {
      evaluations[row.release_id] = {
        status: "skipped",
        reason: typeof report.skip_reason === "string" ? report.skip_reason : undefined,
      };
    } else if (row.status === "passed" || row.status === "failed") {
      evaluations[row.release_id] = { status: row.status };
    }
  }

  // "Getting stale": review-by dates of the ACTIVE release's manifest. Hidden
  // entirely (not an empty shell) when every item is evergreen.
  let stale: StaleQueueData = null;
  const releaseRows = releasesResult.data ?? [];
  const active = releaseRows.find((release) => release.status === "active");
  if (isOperator && active && !allEvergreen(active.manifest, active)) {
    const rowsDue = staleQueue(active.manifest, active);
    const { data: items } = await supabase
      .from("company_brain_release_items")
      .select("id,candidate_id")
      .eq("release_id", active.id);
    const itemIdsByCandidate: Record<string, string> = {};
    for (const item of items ?? []) itemIdsByCandidate[item.candidate_id] = item.id;
    stale = { releaseId: active.id, rows: rowsDue, itemIdsByCandidate };
  }

  return {
    candidates,
    reviewsByCandidate,
    isOperator,
    releases: releaseRows.map((release) => ({
      id: release.id,
      version: release.version,
      title: release.title,
      status: release.status,
    })),
    evaluations,
    stale,
  };
}

function previewData(): LearningPageData {
  const preview = previewLearning();
  const candidates: LearningCandidateView[] = preview.candidates.map((candidate) => ({
    id: candidate.id,
    title: candidate.title,
    summary: candidate.summary,
    status: candidate.status,
    sensitiveDataDetected: Boolean(candidate.sensitive_data_detected),
    redactionReplacements: candidate.sensitive_data_detected ? 1 : 0,
    sanitizedContent: candidate.summary,
    sourceWorkspaceMode: "company",
    sourceChannel: "dialog",
    reviewNote: null,
    createdAt: candidate.created_at,
    submittedByYou: false,
  }));
  return {
    candidates,
    reviewsByCandidate: new Map(),
    isOperator: preview.isAdmin,
    releases: preview.releases,
    evaluations: {},
    stale: null,
  };
}

export default async function LearningPage() {
  await connection();
  const identity = await requireDashboardIdentity();
  const { candidates, reviewsByCandidate, isOperator, releases, evaluations, stale } = previewMode
    ? previewData()
    : await loadLearning(identity);

  return (
    <div className={`page ${styles.page}`}>
      <WorkspacePageHeader
        eyebrow="Company intelligence"
        title="Review inbox"
        description="Review suggested knowledge before making it available to the team."
        actions={<Link className="secondary-button" href="/knowledge"><BookOpenCheck size={15} /> Knowledge library</Link>}
      />

      <section aria-label="Review overview">
        <StatTiles items={[
          { label: "Ready for review", value: candidates.filter((candidate) => candidate.status === "submitted").length, tone: "accent" },
          { label: "Approved for publishing", value: candidates.filter((candidate) => candidate.status === "approved").length },
          { label: "With authors for changes", value: candidates.filter((candidate) => candidate.status === "needs_changes").length },
        ]} />
      </section>
      <ManagementTabs label="Review workspace" sections={[
        { id: "submissions", label: isOperator ? "Submissions" : "Your submissions", count: candidates.length, content: <LearningInbox candidates={candidates} reviews={Object.fromEntries(reviewsByCandidate)} isOperator={isOperator} /> },
        { id: "publishing", label: "Publishing", count: releases.length, content: <div className={styles.stack}><div><h2 className={styles.sectionTitle}>From approved to available</h2><p className={styles.sectionCopy}>Build a release from reviewed knowledge, evaluate it, then make it available to the team.</p></div>        <BrainReleasePanel
          approvedCandidates={candidates
            .filter((candidate) => candidate.status === "approved")
            .map((candidate) => ({ id: candidate.id, title: candidate.title, summary: candidate.summary }))}
          evaluations={evaluations}
          isOperator={isOperator}
          releases={releases}
        /></div> },
        ...(stale ? [{ id: "freshness", label: "Keep current", count: stale.rows.length, content:           <BrainStaleQueue
            itemIdsByCandidate={stale.itemIdsByCandidate}
            releaseId={stale.releaseId}
            rows={stale.rows}
          /> }] : []),
      ]} />
    </div>
  );
}
