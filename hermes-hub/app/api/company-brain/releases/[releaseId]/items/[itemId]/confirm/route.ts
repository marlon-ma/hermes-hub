import { NextResponse } from "next/server";
import { DEFAULT_REVIEW_DAYS } from "@/lib/hermes/brain-freshness";
import { recordAuditEvent } from "@/lib/hermes/audit";
import { requireCompanyBrainOperator } from "@/lib/hermes/company-brain-access";
import { DashboardAuthError } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// [Still accurate]: restart the item's review cycle. This is a narrow manifest
// update — the release's items and content hash are untouched, so the live
// container content stays byte-identical; the fresh review_by lands in item
// frontmatter on the next Company Base refresh after re-activation.
export async function PATCH(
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
    const [{ data: release, error: releaseError }, { data: item, error: itemError }] =
      await Promise.all([
        supabase
          .from("company_brain_releases")
          .select("id,status,manifest")
          .eq("id", releaseId)
          .eq("organization_id", identity.organizationId)
          .maybeSingle(),
        supabase
          .from("company_brain_release_items")
          .select("id,candidate_id,release_id")
          .eq("id", itemId)
          .eq("organization_id", identity.organizationId)
          .maybeSingle(),
      ]);
    if (releaseError || itemError) {
      return NextResponse.json({ error: "The review could not be recorded." }, { status: 502 });
    }
    if (!release || !item || item.release_id !== release.id) {
      return NextResponse.json({ error: "This item no longer exists." }, { status: 404 });
    }
    if (release.status !== "active") {
      return NextResponse.json(
        { error: "Only items of the active release can be re-confirmed." },
        { status: 409 },
      );
    }

    const manifest = (release.manifest ?? {}) as { items?: Array<Record<string, unknown>> };
    const entries = Array.isArray(manifest.items) ? manifest.items : [];
    let touched = false;
    const now = new Date().toISOString();
    const nextEntries = entries.map((entry) => {
      if (!entry || entry.candidate_id !== item.candidate_id) return entry;
      touched = true;
      return {
        ...entry,
        // Pin the cycle length explicitly so a pre-feature entry keeps the
        // same 90-day default it was judged against.
        review_after_days:
          "review_after_days" in entry ? entry.review_after_days : DEFAULT_REVIEW_DAYS,
        review_confirmed_at: now,
      };
    });
    if (!touched) {
      return NextResponse.json({ error: "This item no longer exists." }, { status: 404 });
    }

    const { error: updateError } = await supabase
      .from("company_brain_releases")
      .update({ manifest: { ...manifest, items: nextEntries }, updated_at: now })
      .eq("id", release.id)
      .eq("status", "active");
    if (updateError) {
      return NextResponse.json({ error: "The review could not be recorded." }, { status: 502 });
    }

    void recordAuditEvent({
      organizationId: identity.organizationId,
      subjectUserId: identity.userId,
      actorType: "user",
      actorId: identity.userId,
      eventType: "company_brain.item.review_confirmed",
      objectType: "company_brain_release_item",
      objectId: item.id,
      metadata: { release_id: release.id, candidate_id: item.candidate_id },
    });

    return NextResponse.json({ status: "confirmed", reviewConfirmedAt: now });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "The review could not be recorded." }, { status: 502 });
  }
}
