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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** GET /api/personal/import/jobs/[jobId] — one of the caller's import jobs. */
export async function GET(
  _request: Request,
  context: { params: Promise<{ jobId: string }> },
) {
  try {
    await requireDashboardIdentity();
    const { jobId } = await context.params;
    if (!UUID.test(jobId)) {
      return NextResponse.json({ error: "Invalid import job." }, { status: 400 });
    }
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("personal_import_jobs")
      .select(PERSONAL_IMPORT_JOB_COLUMNS)
      .eq("id", jobId)
      .maybeSingle();
    if (error) {
      return NextResponse.json({ error: "The import job is temporarily unavailable." }, { status: 502 });
    }
    if (!data) {
      return NextResponse.json({ error: "Import job not found." }, { status: 404 });
    }
    return NextResponse.json({ job: toPersonalImportJob(data as Record<string, unknown>) });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "The import job is temporarily unavailable." }, { status: 502 });
  }
}
