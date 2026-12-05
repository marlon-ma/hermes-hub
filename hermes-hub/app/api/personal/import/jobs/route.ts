import { NextResponse } from "next/server";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import {
  PERSONAL_IMPORT_JOB_COLUMNS,
  toPersonalImportJob,
} from "@/lib/hermes/personal-import";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

/** GET /api/personal/import/jobs — the caller's import jobs, newest first. */
export async function GET() {
  try {
    await requireDashboardIdentity();
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("personal_import_jobs")
      .select(PERSONAL_IMPORT_JOB_COLUMNS)
      .order("created_at", { ascending: false })
      .limit(50);
    if (error) {
      return NextResponse.json({ error: "Import jobs are temporarily unavailable." }, { status: 502 });
    }
    return NextResponse.json({
      jobs: (data ?? []).map((row) => toPersonalImportJob(row as Record<string, unknown>)),
    });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Import jobs are temporarily unavailable." }, { status: 502 });
  }
}
