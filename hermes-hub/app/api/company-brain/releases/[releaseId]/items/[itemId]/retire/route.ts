import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { manifestPaths, isItemKind, type BrainItemKind } from "@/lib/hermes/brain-release";
import { recordAuditEvent } from "@/lib/hermes/audit";
import { requireCompanyBrainOperator } from "@/lib/hermes/company-brain-access";
import { DashboardAuthError } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

// [Retire]: queue a new draft release that is the active release minus this
// item — same composition rules as the composer route, prefilled server-side.
// The draft still goes through the normal Activate step (and its shadow-eval
// gate); nothing leaves the runtime until the operator ships the new version.
export async function POST(
  _request: Request,
  context: { params: Promise<{ releaseId: string; itemId: string }> },
) {
  try {
    const identity = await requireCompanyBrainOperator();
    const { releaseId, itemId } = await context.params;
    if (!UUID.test(releaseId) || !UUID.test(itemId)) {
      return NextResponse.json({ error: "This item no longer exists." }, { status: 404 });
    }

    const supabase = await createClient();
    const { data: release, error: releaseError } = await supabase
      .from("company_brain_releases")
      .select("id,version,status,title,manifest")
      .eq("id", releaseId)
      .eq("organization_id", identity.organizationId)
      .maybeSingle();
    if (releaseError) {
      return NextResponse.json({ error: "The retirement could not be queued." }, { status: 502 });
    }
    if (!release) {
      return NextResponse.json({ error: "This release no longer exists." }, { status: 404 });
    }
    if (release.status !== "active") {
      return NextResponse.json(
        { error: "Only items of the active release can be retired." },
        { status: 409 },
      );
    }

    const { data: items, error: itemsError } = await supabase
      .from("company_brain_release_items")
      .select("id,candidate_id,item_kind,title,content,content_hash")
      .eq("release_id", release.id)
      .order("created_at", { ascending: true });
    if (itemsError || !items) {
      return NextResponse.json({ error: "The retirement could not be queued." }, { status: 502 });
    }
    const retired = items.find((row) => row.id === itemId);
    if (!retired) {
      return NextResponse.json({ error: "This item no longer exists." }, { status: 404 });
    }
    const remaining = items.filter((row) => row.id !== itemId);
    if (remaining.length === 0) {
      return NextResponse.json(
        { error: "This is the release's only item — compose a replacement release instead of retiring it." },
        { status: 400 },
      );
    }

    // Carry the old manifest's per-item metadata (credit, review cycle) over.
    const oldEntries = new Map<string, Record<string, unknown>>();
    const manifest = (release.manifest ?? {}) as { items?: Array<Record<string, unknown>> };
    for (const entry of Array.isArray(manifest.items) ? manifest.items : []) {
      if (entry && typeof entry.candidate_id === "string") oldEntries.set(entry.candidate_id, entry);
    }

    const hashes = remaining.map((row) => row.content_hash);
    const releaseHash = sha256([...hashes].sort().join("\n"));
    const { data: duplicate } = await supabase
      .from("company_brain_releases")
      .select("version")
      .eq("organization_id", identity.organizationId)
      .eq("content_hash", releaseHash)
      .maybeSingle();
    if (duplicate) {
      return NextResponse.json(
        { error: `A release with exactly this content already exists (v${duplicate.version}). Activate that instead.` },
        { status: 409 },
      );
    }

    // version = max + 1 with one retry, same shape as the composer route.
    let draft: { id: string; version: number } | null = null;
    for (let attempt = 0; attempt < 2 && !draft; attempt += 1) {
      const { data: latest } = await supabase
        .from("company_brain_releases")
        .select("version")
        .eq("organization_id", identity.organizationId)
        .order("version", { ascending: false })
        .limit(1)
        .maybeSingle();
      const version = (latest?.version ?? 0) + 1;
      const paths = manifestPaths(
        version,
        remaining.map((row) => ({
          kind: (isItemKind(row.item_kind) ? row.item_kind : "knowledge") as BrainItemKind,
          title: row.title,
        })),
      );
      const nextManifest = {
        generated_at: new Date().toISOString(),
        items: remaining.map((row, index) => {
          const carried = oldEntries.get(row.candidate_id) ?? {};
          return {
            ...carried,
            candidate_id: row.candidate_id,
            item_kind: row.item_kind,
            title: row.title,
            content_hash: row.content_hash,
            path: paths[index],
          };
        }),
      };
      const { data: inserted, error: insertError } = await supabase
        .from("company_brain_releases")
        .insert({
          organization_id: identity.organizationId,
          version,
          status: "draft",
          title: release.title,
          release_notes: `Retires “${retired.title}” from v${release.version} (review overdue).`,
          content_hash: releaseHash,
          manifest: nextManifest,
          created_by: identity.userId,
        })
        .select("id,version")
        .maybeSingle();
      if (inserted) {
        draft = inserted;
        break;
      }
      if (insertError?.code !== "23505") {
        return NextResponse.json({ error: "The retirement could not be queued." }, { status: 502 });
      }
    }
    if (!draft) {
      return NextResponse.json(
        { error: "Another release was composed at the same time. Try again." },
        { status: 409 },
      );
    }

    const { error: itemInsertError } = await supabase.from("company_brain_release_items").insert(
      remaining.map((row) => ({
        organization_id: identity.organizationId,
        release_id: draft!.id,
        candidate_id: row.candidate_id,
        item_kind: row.item_kind,
        title: row.title,
        content: row.content,
        content_hash: row.content_hash,
      })),
    );
    if (itemInsertError) {
      await supabase
        .from("company_brain_releases")
        .update({ status: "failed", updated_at: new Date().toISOString() })
        .eq("id", draft.id);
      return NextResponse.json({ error: "The retirement could not be queued." }, { status: 502 });
    }

    void recordAuditEvent({
      organizationId: identity.organizationId,
      subjectUserId: identity.userId,
      actorType: "user",
      actorId: identity.userId,
      eventType: "company_brain.item.retirement_queued",
      objectType: "company_brain_release",
      objectId: draft.id,
      metadata: {
        from_release_id: release.id,
        retired_candidate_id: retired.candidate_id,
        version: draft.version,
      },
    });

    return NextResponse.json(
      { release: { id: draft.id, version: draft.version, status: "draft" } },
      { status: 201 },
    );
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "The retirement could not be queued." }, { status: 502 });
  }
}
