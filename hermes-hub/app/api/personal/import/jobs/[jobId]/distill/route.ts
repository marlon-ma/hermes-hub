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

/**
 * POST /api/personal/import/jobs/[jobId]/distill — request another
 * distillation pass over an already-archived import (for example after
 * switching the sensitivity policy).
 *
 * Convention (mirrors how the worker claims): the row goes back to
 * status='archived' with progress.request_distill=true; the DB trigger forces
 * the claimable shape (claimed_by/lease cleared) and the worker picks it up
 * on its next poll. Body is optional JSON: {"policy": "strict"|"personal"}.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ jobId: string }> },
) {
  try {
    const identity = await requireDashboardIdentity();
    void identity;
    const { jobId } = await context.params;
    if (!UUID.test(jobId)) {
      return NextResponse.json({ error: "Invalid import job." }, { status: 400 });
    }

    let policy: "strict" | "personal" | undefined;
    const raw = await request.text();
    if (raw.trim()) {
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
      }
      if (body.policy !== undefined) {
        if (body.policy !== "strict" && body.policy !== "personal") {
          return NextResponse.json({ error: "Invalid sensitivity policy." }, { status: 400 });
        }
        policy = body.policy;
      }
    }

    const supabase = await createClient();
    const { data: existing, error: readError } = await supabase
      .from("personal_import_jobs")
      .select("id,status,progress")
      .eq("id", jobId)
      .maybeSingle();
    if (readError) {
      return NextResponse.json({ error: "The import job is temporarily unavailable." }, { status: 502 });
    }
    if (!existing) {
      return NextResponse.json({ error: "Import job not found." }, { status: 404 });
    }
    if (!["archived", "done", "failed"].includes(String(existing.status))) {
      return NextResponse.json(
        { error: "This import is still running — wait for it to finish first." },
        { status: 409 },
      );
    }

    const progress =
      existing.progress && typeof existing.progress === "object" && !Array.isArray(existing.progress)
        ? (existing.progress as Record<string, unknown>)
        : {};
    const { data, error } = await supabase
      .from("personal_import_jobs")
      .update({
        progress: { ...progress, request_distill: true },
        status: "archived",
        ...(policy ? { sensitivity_policy: policy } : {}),
      })
      .eq("id", jobId)
      .select(PERSONAL_IMPORT_JOB_COLUMNS)
      .single();
    if (error || !data) {
      // The transition trigger rejects anything but the re-run shape.
      return NextResponse.json(
        { error: "Only a finished import can be distilled again." },
        { status: 409 },
      );
    }
    return NextResponse.json({ job: toPersonalImportJob(data as Record<string, unknown>) });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "The distillation request failed." }, { status: 502 });
  }
}
