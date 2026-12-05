import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import {
  isItemKind,
  manifestPaths,
  type BrainItemKind,
} from "@/lib/hermes/brain-release";
import { DEFAULT_REVIEW_DAYS, REVIEW_CYCLE_OPTIONS } from "@/lib/hermes/brain-freshness";
import { recordAuditEvent } from "@/lib/hermes/audit";
import { requireCompanyBrainOperator } from "@/lib/hermes/company-brain-access";
import { DashboardAuthError } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export async function POST(request: Request) {
  try {
    const identityPromise = requireCompanyBrainOperator();
    const bodyPromise = request.json() as Promise<Record<string, unknown>>;
    const [identity, body] = await Promise.all([identityPromise, bodyPromise]);

    const title = typeof body.title === "string" ? body.title.trim() : "";
    const releaseNotes = typeof body.releaseNotes === "string" ? body.releaseNotes.trim() : "";
    const candidateIds = Array.isArray(body.candidateIds) ? body.candidateIds : null;
    const rawKinds =
      body.itemKinds && typeof body.itemKinds === "object" ? (body.itemKinds as Record<string, unknown>) : {};
    // Freshness lifecycle: per-item review cycle (days), null = evergreen.
    // Anything unexpected falls back to the 90-day default rather than 400ing
    // an otherwise-valid composition.
    const rawCycles =
      body.reviewCycles && typeof body.reviewCycles === "object"
        ? (body.reviewCycles as Record<string, unknown>)
        : {};
    const reviewCycle = (id: string): number | null => {
      const raw = rawCycles[id];
      if (raw === null) return null;
      return typeof raw === "number" && (REVIEW_CYCLE_OPTIONS as readonly number[]).includes(raw)
        ? raw
        : DEFAULT_REVIEW_DAYS;
    };

    if (!title || title.length > 160) {
      return NextResponse.json({ error: "Give the release a title (1–160 characters)." }, { status: 400 });
    }
    if (releaseNotes.length > 4000) {
      return NextResponse.json({ error: "Keep release notes under 4,000 characters." }, { status: 400 });
    }
    if (!candidateIds || candidateIds.length === 0) {
      return NextResponse.json({ error: "Select at least one approved candidate." }, { status: 400 });
    }
    if (candidateIds.length > 40 || candidateIds.some((id) => typeof id !== "string" || !UUID.test(id))) {
      return NextResponse.json({ error: "The candidate selection is invalid." }, { status: 400 });
    }
    const uniqueIds = [...new Set(candidateIds as string[])];

    const supabase = await createClient();
    const { data: candidates, error: candidatesError } = await supabase
      .from("company_learning_candidates")
      .select("id,title,sanitized_content,status,submitted_by,redaction_summary")
      .eq("organization_id", identity.organizationId)
      .in("id", uniqueIds);
    if (candidatesError) {
      return NextResponse.json({ error: "The release could not be composed." }, { status: 502 });
    }
    const byId = new Map((candidates ?? []).map((row) => [row.id, row]));
    for (const id of uniqueIds) {
      const row = byId.get(id);
      if (!row) {
        return NextResponse.json({ error: "A selected candidate no longer exists." }, { status: 400 });
      }
      if (row.status !== "approved") {
        return NextResponse.json(
          { error: `“${row.title}” is not approved — only approved candidates can ship.` },
          { status: 400 },
        );
      }
    }

    // Attribution: submitters who consented are credited by name; the rest ship
    // as "a Stack teammate". Emails come from the operator-gated people RPC.
    const { data: people } = await supabase.rpc("list_company_people", {
      target_organization_id: identity.organizationId,
    });
    const emailByUser = new Map(
      ((people ?? []) as Array<Record<string, unknown>>).map((row) => [String(row.user_id), String(row.email ?? "")]),
    );

    // Deterministic manifest order (kind, then title) so identical selections
    // always hash and render identically.
    const items = uniqueIds
      .map((id) => {
        const row = byId.get(id)!;
        const kind: BrainItemKind = isItemKind(rawKinds[id]) ? (rawKinds[id] as BrainItemKind) : "knowledge";
        const summary = (row.redaction_summary ?? {}) as Record<string, unknown>;
        const creditedTo =
          summary.credit !== false
            ? emailByUser.get(String(row.submitted_by)) || "a Stack teammate"
            : "a Stack teammate";
        return { candidateId: id, kind, title: row.title, content: row.sanitized_content, contentHash: sha256(row.sanitized_content), creditedTo };
      })
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.title.localeCompare(b.title) || a.candidateId.localeCompare(b.candidateId));

    const hashes = items.map((item) => item.contentHash);
    if (new Set(hashes).size !== hashes.length) {
      return NextResponse.json({ error: "An identical learning is already in this release." }, { status: 409 });
    }
    const releaseHash = sha256([...hashes].sort().join("\n"));

    const { data: duplicate } = await supabase
      .from("company_brain_releases")
      .select("version")
      .eq("organization_id", identity.organizationId)
      .eq("content_hash", releaseHash)
      .maybeSingle();
    if (duplicate) {
      return NextResponse.json(
        { error: `A release with exactly this content already exists (v${duplicate.version}).` },
        { status: 409 },
      );
    }

    // version = max + 1 with one retry: unique(organization_id, version)
    // turns a concurrent composer into a clean 409 instead of a corrupt ledger.
    let release: { id: string; version: number } | null = null;
    for (let attempt = 0; attempt < 2 && !release; attempt += 1) {
      const { data: latest } = await supabase
        .from("company_brain_releases")
        .select("version")
        .eq("organization_id", identity.organizationId)
        .order("version", { ascending: false })
        .limit(1)
        .maybeSingle();
      const version = (latest?.version ?? 0) + 1;
      const paths = manifestPaths(version, items.map((item) => ({ kind: item.kind, title: item.title })));
      const manifest = {
        generated_at: new Date().toISOString(),
        items: items.map((item, index) => ({
          candidate_id: item.candidateId,
          item_kind: item.kind,
          title: item.title,
          content_hash: item.contentHash,
          path: paths[index],
          credited_to: item.creditedTo,
          review_after_days: reviewCycle(item.candidateId),
        })),
      };
      const { data: inserted, error: insertError } = await supabase
        .from("company_brain_releases")
        .insert({
          organization_id: identity.organizationId,
          version,
          status: "draft",
          title,
          release_notes: releaseNotes,
          content_hash: releaseHash,
          manifest,
          created_by: identity.userId,
        })
        .select("id,version")
        .maybeSingle();
      if (inserted) {
        release = inserted;
        break;
      }
      if (insertError?.code !== "23505") {
        return NextResponse.json({ error: "The release could not be composed." }, { status: 502 });
      }
      // 23505 on the version key: someone else took this version — retry once.
    }
    if (!release) {
      return NextResponse.json({ error: "Another release was composed at the same time. Try again." }, { status: 409 });
    }

    const { error: itemsError } = await supabase.from("company_brain_release_items").insert(
      items.map((item) => ({
        organization_id: identity.organizationId,
        release_id: release!.id,
        candidate_id: item.candidateId,
        item_kind: item.kind,
        title: item.title,
        content: item.content,
        content_hash: item.contentHash,
      })),
    );
    if (itemsError) {
      // A draft with no items is unusable; mark it failed so the UI is honest.
      await supabase
        .from("company_brain_releases")
        .update({ status: "failed", updated_at: new Date().toISOString() })
        .eq("id", release.id);
      const status = itemsError.code === "23505" ? 409 : 502;
      const message =
        itemsError.code === "23505"
          ? "An identical learning is already in this release."
          : "The release could not be composed.";
      return NextResponse.json({ error: message }, { status });
    }

    // Best-effort audit trail; the release row itself is the durable record.
    void recordAuditEvent({
      organizationId: identity.organizationId,
      subjectUserId: identity.userId,
      actorType: "user",
      actorId: identity.userId,
      eventType: "company_brain.release.composed",
      objectType: "company_brain_release",
      objectId: release.id,
      metadata: { version: release.version, items: items.length },
    });

    return NextResponse.json({ release: { id: release.id, version: release.version, status: "draft" } }, { status: 201 });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }
    return NextResponse.json({ error: "The release could not be composed." }, { status: 502 });
  }
}
