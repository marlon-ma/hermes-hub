import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { requireJobHuntAccess } from "@/lib/hermes/job-hunt-access";
import { ATS_VENDORS, SOURCE_COLUMNS, toSource, type AtsVendor } from "@/lib/hermes/job-hunt";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

const BOARD_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const MAX_SOURCES = 200;

export async function GET() {
  try {
    const identity = await requireDashboardIdentity();
    await requireJobHuntAccess(identity);
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("job_hunt_sources")
      .select(SOURCE_COLUMNS)
      .eq("user_id", identity.userId)
      .order("company_name", { nullsFirst: false });
    if (error) return NextResponse.json({ error: "Watchlist could not be read." }, { status: 502 });
    return NextResponse.json({
      sources: (data ?? []).map((row) => toSource(row as unknown as Record<string, unknown>)),
    });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Watchlist could not be read." }, { status: 502 });
  }
}

/** POST — add one public ATS board to the watchlist. */
export async function POST(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    await requireJobHuntAccess(identity);
    const body = (await request.json()) as Record<string, unknown>;
    const vendor = body.atsVendor;
    const slug = typeof body.boardSlug === "string" ? body.boardSlug.trim() : "";
    if (!ATS_VENDORS.includes(vendor as AtsVendor) || !BOARD_SLUG.test(slug)) {
      return NextResponse.json(
        { error: "Choose a supported ATS and a valid board name." },
        { status: 400 },
      );
    }

    const supabase = await createClient();
    const { count } = await supabase
      .from("job_hunt_sources")
      .select("id", { count: "exact", head: true })
      .eq("user_id", identity.userId);
    if ((count ?? 0) >= MAX_SOURCES) {
      return NextResponse.json(
        { error: `The watchlist holds at most ${MAX_SOURCES} boards.` },
        { status: 409 },
      );
    }

    const companyName = typeof body.companyName === "string" && body.companyName.trim()
      ? body.companyName.trim().slice(0, 200)
      : slug;
    const { data, error } = await supabase
      .from("job_hunt_sources")
      .insert({
        ats_vendor: vendor as AtsVendor,
        board_slug: slug,
        company_name: companyName,
        enabled: body.enabled !== false,
        organization_id: identity.organizationId,
        user_id: identity.userId,
      })
      .select(SOURCE_COLUMNS)
      .single();

    if (error || !data) {
      const message = error?.message ?? "";
      if (message.includes("duplicate key")) {
        return NextResponse.json({ error: "That board is already on the watchlist." }, { status: 409 });
      }
      if (message.includes("Personal Saad is not ready")) {
        return NextResponse.json(
          { error: "Set up My Saad first — Job Hunt runs inside your personal runtime." },
          { status: 409 },
        );
      }
      return NextResponse.json({ error: "The board could not be added." }, { status: 502 });
    }
    return NextResponse.json(
      { source: toSource(data as unknown as Record<string, unknown>) },
      { status: 201 },
    );
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }
    return NextResponse.json({ error: "The board could not be added." }, { status: 502 });
  }
}
