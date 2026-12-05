import "server-only";
import os from "node:os";
import path from "node:path";

/**
 * Know Yourself — personal chat-archive imports.
 *
 * Personal trust domain (see CLAUDE.md): rows live in personal_import_jobs,
 * scoped by RLS to the owner; the Runtime Worker drives the actual pipeline
 * inside the owner's private container. The Hub only stages uploads on disk
 * and reads/updates the job row with the caller's own Supabase session.
 */

export type PersonalImportJobStatus =
  | "uploaded"
  | "archiving"
  | "archived"
  | "distilling"
  | "done"
  | "failed";

export type PersonalImportSensitivityPolicy = "strict" | "personal";

export type PersonalImportJob = {
  counts: Record<string, number>;
  createdAt: string;
  error: string | null;
  factsRetained: number | null;
  id: string;
  progress: Record<string, unknown>;
  sensitivityPolicy: PersonalImportSensitivityPolicy;
  sources: string[];
  status: PersonalImportJobStatus;
  updatedAt: string;
};

export const PERSONAL_IMPORT_JOB_COLUMNS =
  "id,status,sources,counts,progress,sensitivity_policy,facts_retained,error,created_at,updated_at";

const STATUSES = new Set<PersonalImportJobStatus>([
  "uploaded",
  "archiving",
  "archived",
  "distilling",
  "done",
  "failed",
]);

export function toPersonalImportJob(row: Record<string, unknown>): PersonalImportJob {
  const status = STATUSES.has(row.status as PersonalImportJobStatus)
    ? (row.status as PersonalImportJobStatus)
    : "failed";
  const counts: Record<string, number> = {};
  if (row.counts && typeof row.counts === "object" && !Array.isArray(row.counts)) {
    for (const [key, value] of Object.entries(row.counts as Record<string, unknown>)) {
      if (typeof value === "number" && Number.isFinite(value)) counts[key] = value;
    }
  }
  return {
    counts,
    createdAt: typeof row.created_at === "string" ? row.created_at : new Date(0).toISOString(),
    error: typeof row.error === "string" && row.error ? row.error : null,
    factsRetained:
      typeof row.facts_retained === "number" && Number.isFinite(row.facts_retained)
        ? row.facts_retained
        : null,
    id: String(row.id ?? ""),
    progress:
      row.progress && typeof row.progress === "object" && !Array.isArray(row.progress)
        ? (row.progress as Record<string, unknown>)
        : {},
    sensitivityPolicy: row.sensitivity_policy === "personal" ? "personal" : "strict",
    sources: Array.isArray(row.sources)
      ? row.sources.filter((value): value is string => typeof value === "string")
      : [],
    status,
    updatedAt: typeof row.updated_at === "string" ? row.updated_at : new Date(0).toISOString(),
  };
}

/**
 * Host directory where uploaded export files are staged for the Runtime
 * Worker to `docker cp` into the personal container. The worker reads the
 * same base via HERMES_PERSONAL_IMPORT_UPLOAD_DIR, so the two must agree in
 * deployment (they share infra/ env files on the pilot host).
 */
export function personalImportStagingRoot(): string {
  const configured = process.env.HERMES_PERSONAL_IMPORT_UPLOAD_DIR;
  if (configured && configured.trim()) return configured.trim();
  if (process.env.NODE_ENV === "production") return "/home/hermes/runtimes/uploads";
  return path.join(os.tmpdir(), "hermes-import-uploads");
}

export class PersonalImportError extends Error {
  constructor(message: string, public readonly status = 502) {
    super(message);
    this.name = "PersonalImportError";
  }
}
