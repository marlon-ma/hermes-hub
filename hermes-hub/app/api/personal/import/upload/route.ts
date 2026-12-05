import { NextResponse, type NextRequest } from "next/server";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import {
  MultipartError,
  multipartBoundary,
  saveMultipartFiles,
} from "@/lib/hermes/multipart-files";
import { personalImportStagingRoot } from "@/lib/hermes/personal-import";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

// Official exports arrive as one zip per provider; Claude Code history as
// .jsonl. Anything else is not something the importer understands.
const ALLOWED_EXTENSIONS = /\.(zip|jsonl|json|html)$/i;
const MAX_FILES = 8;
const MAX_TOTAL_BYTES = 220 * 1024 * 1024; // ~200MB of exports plus slack

/**
 * POST /api/personal/import/upload — stage AI-chat export files for the
 * caller's Know Yourself import and enqueue a personal_import_jobs row.
 *
 * Files are streamed to <staging root>/<userId>/<jobId>/ before the row is
 * inserted, so the Runtime Worker can never claim a half-written upload. The
 * row id is the same UUID as the staging directory (the insert grant includes
 * `id` for exactly this reason).
 */
export async function POST(request: NextRequest) {
  let stagingDir: string | null = null;
  try {
    const identity = await requireDashboardIdentity();
    const boundary = multipartBoundary(request.headers.get("content-type"));
    if (!boundary || !request.body) {
      return NextResponse.json(
        { error: "Send the export files as multipart/form-data." },
        { status: 400 },
      );
    }
    const declaredLength = Number(request.headers.get("content-length") || "0");
    if (declaredLength > MAX_TOTAL_BYTES + 1024 * 1024) {
      return NextResponse.json(
        { error: "Uploads are limited to about 200MB per import." },
        { status: 413 },
      );
    }

    const jobId = randomUUID();
    stagingDir = path.join(personalImportStagingRoot(), identity.userId, jobId);
    await fs.mkdir(stagingDir, { mode: 0o700, recursive: true });

    const { fields, files } = await saveMultipartFiles(request.body, boundary, stagingDir, {
      maxFiles: MAX_FILES,
      maxTotalBytes: MAX_TOTAL_BYTES,
    });
    if (!files.length) {
      throw new MultipartError("Attach at least one export file.");
    }
    const rejected = files.find(
      (file) => !ALLOWED_EXTENSIONS.test(file.fileName) || file.size === 0,
    );
    if (rejected) {
      throw new MultipartError(
        `"${rejected.originalName || rejected.fileName}" is not a supported export (.zip, .jsonl, .json, .html).`,
      );
    }
    const sensitivityPolicy = fields.policy === "personal" ? "personal" : "strict";

    const supabase = await createClient();
    const { data, error } = await supabase
      .from("personal_import_jobs")
      .insert({
        id: jobId,
        organization_id: identity.organizationId,
        sensitivity_policy: sensitivityPolicy,
        staging_path: stagingDir,
        user_id: identity.userId,
      })
      .select("id,status,sensitivity_policy,created_at")
      .single();
    if (error || !data) {
      await removeStaging(stagingDir);
      stagingDir = null;
      // The insert trigger refuses when no ready personal runtime exists —
      // surface that as the actionable condition it is.
      if (error?.message?.includes("not ready")) {
        return NextResponse.json({ error: "Your Personal Saad is not ready yet." }, { status: 409 });
      }
      return NextResponse.json({ error: "The import could not be enqueued." }, { status: 502 });
    }

    return NextResponse.json(
      {
        files: files.map((file) => ({ name: file.fileName, size: file.size })),
        jobId: data.id,
        sensitivityPolicy,
        status: data.status,
      },
      { status: 201 },
    );
  } catch (error) {
    if (stagingDir) await removeStaging(stagingDir);
    if (error instanceof DashboardAuthError || error instanceof MultipartError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "The upload failed. Try again." }, { status: 502 });
  }
}

async function removeStaging(dir: string): Promise<void> {
  await fs.rm(dir, { force: true, recursive: true }).catch(() => undefined);
}
