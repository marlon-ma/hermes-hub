import { WorkspacePageHeader } from "@/components/workspace-page";
import styles from "@/components/manage-workspace.module.css";
import { BookOpenCheck, MessageCircleQuestion } from "lucide-react";
import Link from "next/link";
import { connection } from "next/server";
import { KnowledgeLibrary, type KnowledgeItemCard } from "@/components/knowledge-library";
import { EmptyState, StatTiles } from "@/components/ui";
import { reviewDueByCandidate } from "@/lib/hermes/brain-freshness";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { previewMode } from "@/lib/hermes/preview";
import { createClient } from "@/lib/supabase/server";

// Knowledge Library: the member-facing surface for the ACTIVE Company Brain
// release. The "members view released brain items" RLS policy scopes the
// query, so this page adds UI over an already-authorized read — no new API.
// (The /library route is the agent-template library, hence /knowledge.)

type LibraryData = {
  release: { version: number; approvedAt: string | null } | null;
  items: KnowledgeItemCard[];
};

async function loadLibrary(organizationId: string): Promise<LibraryData> {
  const supabase = await createClient();
  const { data: release, error: releaseError } = await supabase
    .from("company_brain_releases")
    .select("id,version,manifest,approved_at,activated_at")
    .eq("organization_id", organizationId)
    .eq("status", "active")
    .maybeSingle();
  if (releaseError) throw new Error("The knowledge library could not be loaded. Try again.");
  if (!release) return { release: null, items: [] };

  const { data: items, error: itemsError } = await supabase
    .from("company_brain_release_items")
    .select("id,candidate_id,item_kind,title,content,created_at")
    .eq("release_id", release.id)
    .order("item_kind", { ascending: true })
    .order("title", { ascending: true });
  if (itemsError) throw new Error("Knowledge items could not be loaded. Try again.");

  const dueByCandidate = reviewDueByCandidate(release.manifest, release);
  return {
    release: { version: release.version, approvedAt: release.approved_at },
    items: (items ?? []).map((item) => ({
      id: item.id,
      kind: item.item_kind,
      title: item.title,
      excerpt: item.content.replace(/\s+/g, " ").slice(0, 200),
      releaseVersion: release.version,
      approvedAt: release.approved_at,
      reviewDue: dueByCandidate.get(item.candidate_id) ?? false,
    })),
  };
}

export default async function KnowledgePage() {
  await connection();
  const identity = await requireDashboardIdentity();
  const { release, items } = previewMode
    ? { release: null, items: [] as KnowledgeItemCard[] }
    : await loadLibrary(identity.organizationId);
  const dueCount = items.filter((item) => item.reviewDue).length;

  return (
    <div className={`page ${styles.page}`}>
      <WorkspacePageHeader
        eyebrow="Company intelligence"
        title="Knowledge"
        description={release ? `Approved company knowledge · Brain v${release.version}, ${items.length} item${items.length === 1 ? "" : "s"}.` : "Approved company knowledge, once the first Brain release ships."}
        actions={<Link className="secondary-button" href="/home?workspace=company"><MessageCircleQuestion size={15} /> Ask this knowledge</Link>}
      />

      <section aria-label="Knowledge overview">
        <StatTiles items={[
          { label: "Approved items", value: items.length },
          { label: "Active Brain release", value: release ? `v${release.version}` : "—" },
          { label: "Due for a fresh review", value: dueCount, tone: dueCount > 0 ? "attention" : "well", hint: dueCount > 0 ? "Re-check keeps answers trustworthy" : undefined },
        ]} />
      </section>

      {release ? (
        <KnowledgeLibrary items={items} />
      ) : (
        <EmptyState
          icon={<BookOpenCheck size={22} />}
          title="A shared source of answers"
          description="Useful learnings from your conversations become company knowledge after human review. Your first approved release will appear here."
          actions={<><Link className="secondary-button" href="/home?workspace=company"><MessageCircleQuestion size={14} /> Start a conversation</Link><Link className="ghost-button" href="/learning">View submissions</Link></>}
        />
      )}
    </div>
  );
}
