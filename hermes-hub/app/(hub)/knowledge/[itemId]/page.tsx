import { ArrowLeft, BookOpenCheck, MessageCircleQuestion, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { connection } from "next/server";
import { ChatMarkdown } from "@/components/chat-markdown";
import { KnowledgeKindIcon } from "@/components/knowledge-kind-icon";
import { WorkspacePageHeader } from "@/components/workspace-page";
import styles from "@/components/manage-workspace.module.css";
import { EmptyState, KeyValueList, Note, Panel, Pill, SectionHeader, Stack } from "@/components/ui";
import {
  manifestEntries,
  reviewByDate,
  type ManifestReviewEntry,
} from "@/lib/hermes/brain-freshness";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { previewMode } from "@/lib/hermes/preview";
import { createClient } from "@/lib/supabase/server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isPastDue(due: Date | null): boolean {
  return Boolean(due && due.getTime() < Date.now());
}

function RetiredCard() {
  // RLS hides items of non-active releases from members, so "not visible"
  // and "retired in a newer release" are the same graceful landing.
  return (
    <EmptyState
      icon={<BookOpenCheck size={20} />}
      title="This item is unavailable"
      description="It may have been retired in a newer release, or you may no longer have access."
      actions={<Link className="secondary-button" href="/knowledge"><ArrowLeft size={14} /> Back to Knowledge</Link>}
    />
  );
}

export default async function KnowledgeItemPage({
  params,
}: {
  params: Promise<{ itemId: string }>;
}) {
  await connection();
  const identity = await requireDashboardIdentity();
  const { itemId } = await params;

  const retired = (
    <div className={`page ${styles.page}`}>
      <Link className={styles.backLink} href="/knowledge"><ArrowLeft size={14} /> Knowledge library</Link>
      <WorkspacePageHeader eyebrow="Company intelligence" title="Knowledge item" description="Approved knowledge from your shared Company Brain." />
      <RetiredCard />
    </div>
  );
  if (previewMode || !UUID.test(itemId)) return retired;

  const supabase = await createClient();
  const { data: item, error: itemError } = await supabase
    .from("company_brain_release_items")
    .select("id,release_id,candidate_id,item_kind,title,content")
    .eq("id", itemId)
    .eq("organization_id", identity.organizationId)
    .maybeSingle();
  if (itemError) throw new Error("This knowledge item could not be loaded. Try again.");
  const { data: release, error: releaseError } = item
    ? await supabase
        .from("company_brain_releases")
        .select("id,version,title,status,manifest,approved_at,activated_at")
        .eq("id", item.release_id)
        .maybeSingle()
    : { data: null, error: null };
  if (releaseError) throw new Error("This knowledge release could not be loaded. Try again.");

  if (!item || !release || release.status !== "active") return retired;

  const entry: ManifestReviewEntry =
    manifestEntries(release.manifest).find(
      (candidate) => candidate.candidate_id === item.candidate_id,
    ) ?? {};
  const creditedTo =
    typeof entry.credited_to === "string" && entry.credited_to.trim()
      ? entry.credited_to
      : "a Stack teammate";
  const due = reviewByDate(entry, release);
  const reviewDue = isPastDue(due);
  const approved = release.approved_at
    ? new Date(release.approved_at).toLocaleDateString(undefined, {
        day: "numeric",
        month: "short",
        year: "numeric",
      })
    : "n/a";
  const prefill = encodeURIComponent(`Regarding "${item.title}" in the Company Brain: `);

  return (
    <div className={`page ${styles.page}`}>
      <Link className={styles.backLink} href="/knowledge"><ArrowLeft size={14} /> Knowledge library</Link>
      <WorkspacePageHeader eyebrow="Company intelligence" title={item.title} description={`${item.item_kind} · Brain v${release.version} · approved ${approved}`} actions={<Link className="secondary-button" href={`/home?prefill=${prefill}`}><MessageCircleQuestion size={14} /> Ask Stack about this</Link>} />

      <div className={styles.knowledgeDetail}>
        <Panel as="article" pad="lg" className="ui-rise">
          <ChatMarkdown content={item.content} />
        </Panel>
        <Panel as="aside" className={`ui-rise ${styles.provenance}`} style={{ "--i": 1 } as React.CSSProperties}>
          <Stack gap="lg">
            <SectionHeader as="h2" title="Provenance" style={{ margin: 0 }} actions={<div className="ui-inline" data-gap="sm">
              <Pill tone="accent"><KnowledgeKindIcon kind={item.item_kind} size={12} /> <span style={{ textTransform: "capitalize" }}>{item.item_kind}</span></Pill>
              {reviewDue ? <Pill tone="attention" dot title="This item's review-by date has passed.">Review due</Pill> : null}
            </div>} />
            <KeyValueList plain items={[
              { key: "Release", value: `v${release.version} — ${release.title}` },
              { key: "Approved", value: approved },
              { key: "Credited to", value: creditedTo },
              { key: "Review by", value: due ? due.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "Evergreen — no re-check needed" },
            ]} />
            <Note tone="positive" icon={<ShieldCheck aria-hidden="true" />}>
              Went through explicit human submission, admin review, and a versioned release.
            </Note>
          </Stack>
        </Panel>
      </div>
    </div>
  );
}
