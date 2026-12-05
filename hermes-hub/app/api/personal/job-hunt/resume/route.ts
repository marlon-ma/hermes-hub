import { NextResponse, type NextRequest } from "next/server";
import fs from "node:fs/promises";
import path from "node:path";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { requireJobHuntAccess } from "@/lib/hermes/job-hunt-access";
import { jobHuntStagingRoot, PROFILE_COLUMNS, toProfile } from "@/lib/hermes/job-hunt";
import {
  MultipartError,
  multipartBoundary,
  saveMultipartFiles,
} from "@/lib/hermes/multipart-files";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

const MAX_BYTES = 12 * 1024 * 1024;
const TEXT_EXTENSIONS = /\.(md|markdown|txt)$/i;
const BINARY_EXTENSIONS = /\.(pdf|docx)$/i;

/**
 * POST /api/personal/job-hunt/resume — replace the base resume.
 *
 * Markdown and plain text are read here and become the profile's resume text
 * immediately, because that is the format tailoring actually consumes. PDF and
 * DOCX are staged on the host instead: converting them needs tools that live
 * in the personal container, so the worker's ingest stage does it on the next
 * run and writes `base_resume_markdown` back. Either way the person can edit
 * the markdown afterwards — that text, not the file, is what gets tailored.
 */
export async function POST(request: NextRequest) {
  let stagingDir: string | null = null;
  try {
    const identity = await requireDashboardIdentity();
    await requireJobHuntAccess(identity);
    const boundary = multipartBoundary(request.headers.get("content-type"));
    if (!boundary || !request.body) {
      return NextResponse.json({ error: "Send the resume as multipart/form-data." }, { status: 400 });
    }
    const declaredLength = Number(request.headers.get("content-length") || "0");
    if (declaredLength > MAX_BYTES + 64 * 1024) {
      return NextResponse.json({ error: "Resumes are limited to 12MB." }, { status: 413 });
    }

    const supabase = await createClient();
    const { data: profile } = await supabase
      .from("job_hunt_profiles")
      .select("id")
      .eq("user_id", identity.userId)
      .maybeSingle();
    if (!profile) {
      return NextResponse.json(
        { error: "Save your Job Hunt setup once before uploading a resume." },
        { status: 409 },
      );
    }

    stagingDir = path.join(jobHuntStagingRoot(), identity.userId);
    await fs.mkdir(stagingDir, { recursive: true, mode: 0o700 });
    const saved = await saveMultipartFiles(request.body, boundary, stagingDir, {
      maxFiles: 1,
      maxTotalBytes: MAX_BYTES,
    });
    const file = saved.files[0];
    if (!file) return NextResponse.json({ error: "No file was attached." }, { status: 400 });

    const isText = TEXT_EXTENSIONS.test(file.originalName);
    const isBinary = BINARY_EXTENSIONS.test(file.originalName);
    if (!isText && !isBinary) {
      await fs.rm(path.join(/* turbopackIgnore: true */ stagingDir, file.fileName), { force: true });
      return NextResponse.json(
        { error: "Upload a .md, .txt, .pdf, or .docx resume." },
        { status: 400 },
      );
    }

    // Uploaded files exist only at runtime and are not dependencies to bundle.
    const stagedPath = path.join(/* turbopackIgnore: true */ stagingDir, file.fileName);
    const patch: Record<string, unknown> = {
      base_resume_filename: file.originalName.slice(0, 255),
      base_resume_updated_at: new Date().toISOString(),
    };
    if (isText) {
      patch.base_resume_markdown = (await fs.readFile(/* turbopackIgnore: true */ stagedPath, "utf8")).slice(0, 200000);
      // Nothing left for the worker to convert.
      await fs.rm(stagedPath, { force: true });
    }

    const { data, error } = await supabase
      .from("job_hunt_profiles")
      .update(patch)
      .eq("id", profile.id)
      .select(PROFILE_COLUMNS)
      .single();
    if (error || !data) {
      return NextResponse.json({ error: "The resume could not be saved." }, { status: 502 });
    }

    return NextResponse.json({
      profile: toProfile(data as unknown as Record<string, unknown>),
      // A staged binary has no text yet; the Setup panel says so rather than
      // showing an empty resume as if parsing had succeeded.
      pendingConversion: isBinary,
    });
  } catch (error) {
    if (error instanceof MultipartError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "The resume could not be saved." }, { status: 502 });
  }
}
