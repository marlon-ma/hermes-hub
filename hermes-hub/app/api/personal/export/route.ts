import { NextResponse } from "next/server";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import {
  exportDownloadToken,
  toExportView,
} from "@/lib/hermes/personal-export";
import { previewMode } from "@/lib/hermes/preview";
import { crossOriginBlocked, rateLimit } from "@/lib/hermes/rate-limit";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

const ROW_COLUMNS = "id,status,error_code,passphrase_revealed_at,size_bytes,expires_at";

// Takeout. POST enqueues a personal_exports row (worker: personal_export.py);
// GET reports state and — exactly once — the passphrase. The reveal nulls the
// stored passphrase via service_role, so no later read (API or PostgREST) can
// ever see it again. That is the whole "Copy once" contract.

export async function POST(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    if (crossOriginBlocked(request)) {
      return NextResponse.json({ error: "Cross-origin request rejected." }, { status: 403 });
    }
    if (previewMode) {
      return NextResponse.json({ error: "Exports are not available in UI preview." }, { status: 503 });
    }
    if (!rateLimit(`personal-export:${identity.userId}`, { limit: 3, windowSeconds: 3600 })) {
      return NextResponse.json({ error: "Too many export requests — try again later." }, { status: 429 });
    }
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("request_personal_export");
    if (error || !data) {
      return NextResponse.json(
        { error: error?.message || "Your export could not be started." },
        { status: 403 },
      );
    }
    return NextResponse.json({ id: data, status: "preparing" }, { status: 202 });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Your export could not be started." }, { status: 502 });
  }
}

export async function GET() {
  try {
    const identity = await requireDashboardIdentity();
    if (previewMode) {
      return NextResponse.json(
        { status: "idle", errorCode: null, expiresAt: null, sizeBytes: null },
        { headers: { "Cache-Control": "private, no-store" } },
      );
    }
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("personal_exports")
      .select(ROW_COLUMNS)
      .eq("user_id", identity.userId)
      .maybeSingle();
    if (error) {
      return NextResponse.json({ error: "Your export status is unavailable." }, { status: 502 });
    }
    const view = toExportView(data ?? null);
    const { id, revealed, ...body } = view;

    if (view.status === "ready" && id && view.expiresAt) {
      body.downloadUrl = `/api/personal/export/download?token=${encodeURIComponent(
        exportDownloadToken(id, view.expiresAt),
      )}`;
      if (!revealed) {
        // One-time reveal: read the passphrase with service_role, null it in
        // the same breath. A second tab, a refresh, or a curious PostgREST
        // call all find nothing. Losing the race means losing the passphrase
        // — re-exporting mints a fresh one, which is the honest recovery.
        const admin = createAdminClient();
        const { data: secretRow } = await admin
          .from("personal_exports")
          .select("passphrase")
          .eq("id", id)
          .is("passphrase_revealed_at", null)
          .maybeSingle();
        if (secretRow?.passphrase) {
          const { error: clearError } = await admin
            .from("personal_exports")
            .update({ passphrase: null, passphrase_revealed_at: new Date().toISOString() })
            .eq("id", id)
            .is("passphrase_revealed_at", null);
          if (!clearError) body.passphrase = String(secretRow.passphrase);
        }
      }
    }
    return NextResponse.json(body, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Your export status is unavailable." }, { status: 502 });
  }
}
