/**
 * Job Hunt — the shapes and labels shared by the server loader and the client
 * components.
 *
 * Split out of `job-hunt.ts` because that module is `server-only`: the board
 * and the setup panel need the vendor list, the column definition, and the row
 * mappers as *values*, and importing them from the server module would drag
 * the Supabase client into the browser bundle. Same split as
 * kanban-types.ts / kanban.ts.
 */

export const ATS_VENDORS = [
  "greenhouse",
  "lever",
  "ashby",
  "smartrecruiters",
  "workable",
] as const;
export type AtsVendor = (typeof ATS_VENDORS)[number];

export const ATS_VENDOR_LABELS: Record<AtsVendor, string> = {
  greenhouse: "Greenhouse",
  lever: "Lever",
  ashby: "Ashby",
  smartrecruiters: "SmartRecruiters",
  workable: "Workable",
};

/**
 * The only hosts the apply stage ever visits — every vendor's own apply pages.
 *
 * Registration hands a browser-enabled agent a wildcard allowlist (the
 * product's full-trust default, see 20260825130000_unrestricted_browser_default).
 * Job Hunt does not need that breadth, and it is the one agent that submits
 * things in the owner's name, so saving Setup narrows its policy to this list.
 * Kept in step with runtime-worker/job_hunt/browser.py's ATS_DOMAINS.
 */
export const ATS_BROWSER_DOMAINS = [
  "boards.greenhouse.io",
  "job-boards.greenhouse.io",
  "*.greenhouse.io",
  "jobs.lever.co",
  "*.lever.co",
  "jobs.ashbyhq.com",
  "*.ashbyhq.com",
  "jobs.smartrecruiters.com",
  "*.smartrecruiters.com",
  "apply.workable.com",
  "*.workable.com",
];

export type JobHuntStatus =
  | "discovered" | "scored" | "skipped" | "tailoring" | "ready" | "applying"
  | "applied" | "failed" | "acknowledged" | "screening" | "interview"
  | "offer" | "rejected" | "withdrawn";

export const JOB_HUNT_STATUS_LABELS: Record<JobHuntStatus, string> = {
  discovered: "Discovered",
  scored: "Scored",
  skipped: "Skipped",
  tailoring: "Tailoring",
  ready: "Ready to send",
  applying: "Submitting",
  applied: "Applied",
  failed: "Failed",
  acknowledged: "Acknowledged",
  screening: "Screening",
  interview: "Interview",
  offer: "Offer",
  rejected: "Rejected",
  withdrawn: "Withdrawn",
};

/** The board reads left to right as the life of one application. Statuses that
 *  share a column are the same thing to a person watching: "the pipeline is
 *  still thinking about it" vs "it is out the door". */
export const JOB_HUNT_COLUMNS: Array<{
  key: string;
  label: string;
  hint: string;
  statuses: JobHuntStatus[];
}> = [
  { key: "queue", label: "In review", hint: "Found and being judged", statuses: ["discovered", "scored", "tailoring"] },
  { key: "ready", label: "Ready", hint: "Tailored, waiting to send", statuses: ["ready", "applying"] },
  { key: "applied", label: "Applied", hint: "Sent, waiting to hear back", statuses: ["applied", "acknowledged"] },
  { key: "talking", label: "Talking", hint: "They replied", statuses: ["screening", "interview", "offer"] },
  { key: "closed", label: "Closed", hint: "No longer moving", statuses: ["rejected", "skipped", "failed", "withdrawn"] },
];

export type JobHuntProfile = {
  answerBank: Record<string, string>;
  autoApply: boolean;
  baseResumeFilename: string | null;
  baseResumeMarkdown: string | null;
  baseResumeUpdatedAt: string | null;
  contactEmail: string | null;
  contactPhone: string | null;
  coverLetterNotes: string | null;
  criteria: JobHuntCriteria;
  dailyCap: number;
  followUpAfterDays: number;
  fullName: string | null;
  id: string;
  maxFollowUps: number;
  scoreThreshold: number;
};

export type JobHuntCriteria = {
  excludeCompanies: string[];
  keywords: string[];
  locations: string[];
  minBaseComp: number | null;
  remote: "any" | "remote" | "onsite";
  seniority: string[];
  titles: string[];
};

export type JobHuntSource = {
  atsVendor: AtsVendor;
  boardSlug: string;
  companyName: string | null;
  enabled: boolean;
  id: string;
  lastCheckedAt: string | null;
  lastError: string | null;
};

export type JobHuntPosting = {
  applyEmail: string | null;
  applyUrl: string | null;
  atsVendor: string;
  company: string;
  compensation: string | null;
  discoveredAt: string;
  id: string;
  jdText: string | null;
  location: string | null;
  postedAt: string | null;
  title: string;
  url: string;
};

export type JobHuntApplication = {
  appliedAt: string | null;
  appliedVia: "ats_form" | "email" | null;
  coverLetter: string | null;
  createdAt: string;
  error: string | null;
  evidence: Record<string, unknown>;
  followUpAt: string | null;
  followUpCount: number;
  id: string;
  lastReplyAt: string | null;
  matchScore: number | null;
  ownerNote: string | null;
  posting: JobHuntPosting | null;
  scoreRationale: string | null;
  skipReason: string | null;
  status: JobHuntStatus;
  tailoredResumeMarkdown: string | null;
  updatedAt: string;
};

export type JobHuntEvent = {
  applicationId: string | null;
  createdAt: string;
  detail: Record<string, unknown>;
  id: string;
  kind: string;
  summary: string;
};

export type JobHuntRunStatus = "queued" | "running" | "done" | "failed" | "cancelled";

export type JobHuntRun = {
  counts: Record<string, number>;
  createdAt: string;
  dryRun: boolean;
  error: string | null;
  finishedAt: string | null;
  id: string;
  progress: Record<string, unknown>;
  stage: string | null;
  startedAt: string | null;
  status: JobHuntRunStatus;
  trigger: "manual" | "scheduled";
};

export type JobHuntData = {
  applications: JobHuntApplication[];
  available: boolean;
  events: JobHuntEvent[];
  /** Absent until the person saves the Setup panel once. */
  profile: JobHuntProfile | null;
  message?: string;
  runs: JobHuntRun[];
  sources: JobHuntSource[];
};

export const PROFILE_COLUMNS =
  "id,base_resume_markdown,base_resume_filename,base_resume_updated_at,full_name," +
  "contact_email,contact_phone,criteria,answer_bank,auto_apply,score_threshold," +
  "daily_cap,follow_up_after_days,max_follow_ups,cover_letter_notes";

export const SOURCE_COLUMNS =
  "id,ats_vendor,board_slug,company_name,enabled,last_checked_at,last_error";

export const POSTING_COLUMNS =
  "id,ats_vendor,url,apply_url,apply_email,company,title,location,compensation," +
  "jd_text,posted_at,discovered_at";

export const APPLICATION_COLUMNS =
  "id,status,match_score,score_rationale,skip_reason,tailored_resume_markdown," +
  "cover_letter,applied_at,applied_via,evidence,error,follow_up_at," +
  "follow_up_count,last_reply_at,owner_note,created_at,updated_at";

export const RUN_COLUMNS =
  "id,status,trigger,dry_run,stage,counts,progress,error,started_at,finished_at,created_at";

const STATUSES = new Set<string>(Object.keys(JOB_HUNT_STATUS_LABELS));
const VENDORS = new Set<string>(ATS_VENDORS);

function text(value: unknown, fallback: string | null = null): string | null {
  return typeof value === "string" && value.trim() ? value : fallback;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    : [];
}

function plainObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function toCriteria(value: unknown): JobHuntCriteria {
  const raw = plainObject(value);
  const remote = raw.remote;
  return {
    excludeCompanies: stringList(raw.exclude_companies),
    keywords: stringList(raw.keywords),
    locations: stringList(raw.locations),
    minBaseComp:
      typeof raw.min_base_comp === "number" && Number.isFinite(raw.min_base_comp)
        ? raw.min_base_comp
        : null,
    remote: remote === "remote" || remote === "onsite" ? remote : "any",
    seniority: stringList(raw.seniority),
    titles: stringList(raw.titles),
  };
}

/** Answers are stored free-form so a new ATS question can be added without a
 *  migration; anything non-string is dropped rather than shown as "[object]". */
function toAnswerBank(value: unknown): Record<string, string> {
  const answers: Record<string, string> = {};
  for (const [key, entry] of Object.entries(plainObject(value))) {
    if (typeof entry === "string") answers[key] = entry;
  }
  return answers;
}

function integer(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) ? value : fallback;
}

export function toProfile(row: Record<string, unknown>): JobHuntProfile {
  return {
    answerBank: toAnswerBank(row.answer_bank),
    autoApply: row.auto_apply === true,
    baseResumeFilename: text(row.base_resume_filename),
    baseResumeMarkdown: text(row.base_resume_markdown),
    baseResumeUpdatedAt: text(row.base_resume_updated_at),
    contactEmail: text(row.contact_email),
    contactPhone: text(row.contact_phone),
    coverLetterNotes: text(row.cover_letter_notes),
    criteria: toCriteria(row.criteria),
    dailyCap: integer(row.daily_cap, 10),
    followUpAfterDays: integer(row.follow_up_after_days, 7),
    fullName: text(row.full_name),
    id: String(row.id ?? ""),
    maxFollowUps: integer(row.max_follow_ups, 2),
    scoreThreshold: integer(row.score_threshold, 70),
  };
}

export function toSource(row: Record<string, unknown>): JobHuntSource {
  const vendor = typeof row.ats_vendor === "string" && VENDORS.has(row.ats_vendor)
    ? (row.ats_vendor as AtsVendor)
    : "greenhouse";
  return {
    atsVendor: vendor,
    boardSlug: String(row.board_slug ?? ""),
    companyName: text(row.company_name),
    enabled: row.enabled !== false,
    id: String(row.id ?? ""),
    lastCheckedAt: text(row.last_checked_at),
    lastError: text(row.last_error),
  };
}

export function toPosting(row: Record<string, unknown>): JobHuntPosting {
  return {
    applyEmail: text(row.apply_email),
    applyUrl: text(row.apply_url),
    atsVendor: String(row.ats_vendor ?? "other"),
    company: String(row.company ?? ""),
    compensation: text(row.compensation),
    discoveredAt: text(row.discovered_at) ?? new Date(0).toISOString(),
    id: String(row.id ?? ""),
    jdText: text(row.jd_text),
    location: text(row.location),
    postedAt: text(row.posted_at),
    title: String(row.title ?? ""),
    url: String(row.url ?? ""),
  };
}

export function toApplication(row: Record<string, unknown>): JobHuntApplication {
  const via = row.applied_via;
  // Supabase returns an embedded one-to-one as an object, but the generated
  // types allow an array; normalize both so the drawer never reads undefined.
  const embedded = Array.isArray(row.job_hunt_postings)
    ? (row.job_hunt_postings[0] as Record<string, unknown> | undefined)
    : (row.job_hunt_postings as Record<string, unknown> | undefined);
  return {
    appliedAt: text(row.applied_at),
    appliedVia: via === "ats_form" || via === "email" ? via : null,
    coverLetter: text(row.cover_letter),
    createdAt: text(row.created_at) ?? new Date(0).toISOString(),
    error: text(row.error),
    evidence: plainObject(row.evidence),
    followUpAt: text(row.follow_up_at),
    followUpCount: integer(row.follow_up_count, 0),
    id: String(row.id ?? ""),
    lastReplyAt: text(row.last_reply_at),
    matchScore:
      typeof row.match_score === "number" && Number.isFinite(row.match_score)
        ? row.match_score
        : null,
    ownerNote: text(row.owner_note),
    posting: embedded ? toPosting(embedded) : null,
    scoreRationale: text(row.score_rationale),
    skipReason: text(row.skip_reason),
    status: typeof row.status === "string" && STATUSES.has(row.status)
      ? (row.status as JobHuntStatus)
      : "discovered",
    tailoredResumeMarkdown: text(row.tailored_resume_markdown),
    updatedAt: text(row.updated_at) ?? new Date(0).toISOString(),
  };
}

export function toEvent(row: Record<string, unknown>): JobHuntEvent {
  return {
    applicationId: text(row.application_id),
    createdAt: text(row.created_at) ?? new Date(0).toISOString(),
    detail: plainObject(row.detail),
    id: String(row.id ?? ""),
    kind: String(row.kind ?? "note"),
    summary: String(row.summary ?? ""),
  };
}

export function toRun(row: Record<string, unknown>): JobHuntRun {
  const counts: Record<string, number> = {};
  for (const [key, value] of Object.entries(plainObject(row.counts))) {
    if (typeof value === "number" && Number.isFinite(value)) counts[key] = value;
  }
  const status = row.status;
  return {
    counts,
    createdAt: text(row.created_at) ?? new Date(0).toISOString(),
    dryRun: row.dry_run === true,
    error: text(row.error),
    finishedAt: text(row.finished_at),
    id: String(row.id ?? ""),
    progress: plainObject(row.progress),
    stage: text(row.stage),
    startedAt: text(row.started_at),
    status:
      status === "running" || status === "done" || status === "failed" || status === "cancelled"
        ? status
        : "queued",
    trigger: row.trigger === "scheduled" ? "scheduled" : "manual",
  };
}
