"use client";

import { WorkspacePageHeader } from "@/components/workspace-page";

import {
  Brain,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  CircleCheck,
  CloudUpload,
  Download,
  Eye,
  EyeOff,
  LoaderCircle,
  MessageSquareText,
  Network,
  Pencil,
  RefreshCw,
  RotateCcw,
  Rows3,
  Search,
  ShieldCheck,
  Star,
  Trash2,
  X,
} from "lucide-react";
import * as Dialog from "@radix-ui/react-dialog";
import dynamic from "next/dynamic";
import styles from "./workspace-experience.module.css";
import { Fragment, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { GraphEntity, MemoryGraphData } from "@/components/memory-graph";
import { SearchField, SectionHeader, StatusDot, Toolbar } from "@/components/ui";
import { useAdaptivePoll } from "@/components/use-adaptive-poll";
import { memoryListWindow } from "@/lib/memory-list-window";

const MemoryGraph = dynamic(() => import("@/components/memory-graph"), {
  loading: () => <div className="memory-graph" />,
  ssr: false,
});

/**
 * Memory — the Know Yourself import surface (personal trust domain).
 *
 * One page, one gesture: drop an official AI-chat export (ChatGPT / Claude /
 * Gemini Takeout) and everything downstream is automatic — the runtime detects
 * the source, archives every conversation (searchable within a minute), and
 * distills long-term memories in the background. The page only *watches* that
 * pipeline: it uploads, polls jobs, and searches the archive. The API routes
 * it talks to live under /api/personal/import/* and are built separately, so
 * every fetch here degrades to a calm empty state when a route is missing.
 */

const JOBS_URL = "/api/personal/import/jobs";
const UPLOAD_URL = "/api/personal/import/upload";
const SEARCH_URL = "/api/personal/import/archive/search";

/* Sensitivity preference follows the hub's client-pref precedent (theme,
   composer drafts, chat rail width all live in localStorage). There is no
   server-side user-prefs table exposed to sibling pages, so the policy is
   stored here and sent along with upload + distill calls. */
const SENSITIVITY_KEY = "hermes-memory-sensitivity";
const MASKED_KEY = "hermes-memory-masked";

type SensitivityPolicy = "strict" | "personal";

type ImportJobCounts = {
  approxTokens: number | null;
  candidates: number | null;
  chunksDone: number | null;
  chunksTotal: number | null;
  deduped: number | null;
  factsRetained: number | null;
  newConversations: number | null;
  rejected: number | null;
  retained: number | null;
  unchangedConversations: number | null;
  updatedConversations: number | null;
};

type ImportJob = {
  counts: ImportJobCounts;
  createdAt: string | null;
  error: string | null;
  filename: string | null;
  id: string;
  source: string | null;
  status: string;
};

type UploadItem = {
  error: string | null;
  key: string;
  name: string;
  progress: number; // 0..1 of bytes sent
  size: number;
  status: "uploading" | "done" | "error";
};

type SearchHit = {
  convId: string;
  role: string | null;
  snippet: string;
  source: string | null;
  title: string | null;
  ts: string | null;
};

export type DistilledMemory = {
  content: string;
  id: string;
  importance: number;
  jobId: string | null;
  kind: string;
  observedAt: string | null;
  sensitivity: string;
  sourceAnchor: string | null;
  sourceType: string;
  status: string;
  updatedAt: string;
};

type ConversationMessage = {
  idx: number;
  role: string;
  text: string;
  ts: string;
};

type ConversationView = {
  id: string;
  messages: ConversationMessage[];
  source: string | null;
  title: string | null;
};

const MEMORIES_URL = "/api/personal/memories";
const CONVERSATION_URL = "/api/personal/import/archive/conversations";

const KIND_LABELS: Record<string, string> = {
  decision: "Decisions",
  fact: "Facts",
  other: "Other",
  preference: "Preferences",
  project: "Projects",
};

const KIND_ORDER = ["fact", "preference", "decision", "project", "other"];
/** Kind → StatusDot tone. Replaces the coloured left stripe on library cards. */
const KIND_TONE: Record<string, "info" | "positive" | "accent" | "muted"> = { project: "info", decision: "positive", preference: "accent", fact: "muted" };

const ENTITY_LEGEND: { color: string; key: string; label: string }[] = [
  { key: "person", label: "People", color: "#e08a3c" },
  { key: "organization", label: "Organizations", color: "#4f9ee8" },
  { key: "project", label: "Projects", color: "#2f9e6e" },
  { key: "place", label: "Places", color: "#c47fd6" },
  { key: "topic", label: "Topics", color: "#7f8db0" },
  { key: "tool", label: "Tools", color: "#d65a5a" },
  { key: "other", label: "Other", color: "#9aa0a6" },
];

const PREVIEW_MEMORIES: DistilledMemory[] = [
  {
    content: "The user is a non-coder who plans to use AI tools for software development.",
    id: "mock-1",
    importance: 2,
    jobId: null,
    kind: "fact",
    observedAt: null,
    sensitivity: "none",
    sourceAnchor: null,
    sourceType: "imported_archive",
    status: "approved",
    updatedAt: new Date().toISOString(),
  },
  {
    content:
      "The user is building a personal Facebook Marketplace deal-finder that monitors listings and delivers automated alerts.",
    id: "mock-2",
    importance: 3,
    jobId: null,
    kind: "project",
    observedAt: null,
    sensitivity: "none",
    sourceAnchor: null,
    sourceType: "imported_archive",
    status: "approved",
    updatedAt: new Date().toISOString(),
  },
  {
    content: "The user prefers answers in Chinese, with product copy written in English.",
    id: "mock-3",
    importance: 2,
    jobId: null,
    kind: "preference",
    observedAt: null,
    sensitivity: "none",
    sourceAnchor: null,
    sourceType: "imported_archive",
    status: "approved",
    updatedAt: new Date().toISOString(),
  },
];

const PREVIEW_GRAPH: MemoryGraphData = {
  entities: [
    {
      degree: 2,
      id: "ent-1",
      importance: 3,
      memoryCount: 2,
      memoryIds: ["mock-1", "mock-2"],
      name: "Stack",
      type: "organization",
    },
    {
      degree: 2,
      id: "ent-2",
      importance: 3,
      memoryCount: 3,
      memoryIds: ["mock-1", "mock-2", "mock-3"],
      name: "User",
      type: "person",
    },
    {
      degree: 1,
      id: "ent-3",
      importance: 2,
      memoryCount: 1,
      memoryIds: ["mock-2"],
      name: "Facebook Marketplace deal-finder",
      type: "project",
    },
  ],
  memories: PREVIEW_MEMORIES.map((memory) => ({
    content: memory.content,
    id: memory.id,
    importance: memory.importance,
    kind: memory.kind,
  })),
  relations: [
    {
      confidence: 1,
      id: "rel-1",
      object: "User",
      objectId: "ent-2",
      predicate: "employs",
      strength: 2,
      subject: "Stack",
      subjectId: "ent-1",
    },
    {
      confidence: 1,
      id: "rel-2",
      object: "Facebook Marketplace deal-finder",
      objectId: "ent-3",
      predicate: "builds",
      strength: 1,
      subject: "User",
      subjectId: "ent-2",
    },
  ],
};

const TERMINAL_STATUSES = new Set(["done", "failed"]);

type JobProgress =
  | { kind: "determinate"; fraction: number }
  | { kind: "indeterminate" }
  | null;

/** Friendly stage line per status. `done` is composed with facts_retained. */
const STAGE_LABELS: Record<string, string> = {
  archived: "Conversations searchable — distilling memories in the background…",
  archiving: "Archiving conversations…",
  distilling: "Conversations searchable — distilling memories in the background…",
  uploaded: "Received — waiting for your runtime to pick it up…",
};

const SOURCE_LABELS: Record<string, string> = {
  chatgpt: "ChatGPT",
  claude: "Claude",
  "claude-code": "Claude Code",
  claude_code: "Claude Code",
  claudecode: "Claude Code",
  gemini: "Gemini",
};

function sourceLabel(source: string | null): string | null {
  if (!source) return null;
  return SOURCE_LABELS[source.toLowerCase()] ?? source;
}

function sourceKey(source: string | null): string {
  const label = sourceLabel(source);
  if (label === "Claude Code") return "claude-code";
  if (label === "ChatGPT") return "chatgpt";
  if (label === "Claude") return "claude";
  if (label === "Gemini") return "gemini";
  return "unknown";
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/* The job row carries a progress/counts jsonb written by the worker as it
   goes; keys are read with snake_case first (the wire contract) and a couple
   of tolerant fallbacks so a shape tweak on the worker side degrades to
   "field hidden", never to a crash. */
function normalizeCounts(raw: unknown): ImportJobCounts {
  const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    approxTokens: asNumber(record.approx_tokens) ?? asNumber(record.approxTokens),
    candidates: asNumber(record.candidates) ?? asNumber(record.candidates),
    chunksDone: asNumber(record.chunks_done) ?? asNumber(record.chunksDone),
    chunksTotal: asNumber(record.chunks_total) ?? asNumber(record.chunksTotal),
    deduped: asNumber(record.deduped) ?? asNumber(record.deduped),
    factsRetained: asNumber(record.facts_retained) ?? asNumber(record.factsRetained),
    newConversations: asNumber(record.new) ?? asNumber(record.conversations_new),
    rejected: asNumber(record.rejected) ?? asNumber(record.rejected),
    retained: asNumber(record.retained) ?? asNumber(record.retained),
    unchangedConversations: asNumber(record.unchanged) ?? asNumber(record.conversations_unchanged),
    updatedConversations: asNumber(record.updated) ?? asNumber(record.conversations_updated),
  };
}

function normalizeJob(raw: unknown): ImportJob | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const id = asString(record.id) ?? asString(record.jobId) ?? asString(record.job_id);
  if (!id) return null;
  /* `counts` carries the archive totals (new/updated/unchanged) and `progress`
     mirrors the importer's latest progress.json line (chunks_done, facts_retained,
     approx_tokens) — the strip needs fields from both, so merge before mapping.
     `factsRetained` is also lifted to a top-level column on the job row. */
  const progress = record.progress && typeof record.progress === "object" ? (record.progress as Record<string, unknown>) : {};
  const countsRaw = record.counts && typeof record.counts === "object" ? (record.counts as Record<string, unknown>) : {};
  const counts = normalizeCounts({ ...progress, ...countsRaw });
  counts.factsRetained ??= asNumber(record.factsRetained) ?? asNumber(record.facts_retained);
  const sources = Array.isArray(record.sources)
    ? record.sources.map((entry) => asString(entry)).filter((entry): entry is string => entry !== null)
    : [];
  return {
    counts,
    createdAt: asString(record.created_at) ?? asString(record.createdAt),
    error: asString(record.error) ?? asString(record.error_message) ?? asString(record.errorMessage),
    filename: asString(record.filename) ?? asString(record.file_name) ?? asString(record.fileName),
    id,
    source: asString(record.source) ?? (sources.length > 0 ? sources.join(" + ") : null),
    status: (asString(record.status) ?? "uploaded").toLowerCase(),
  };
}

function normalizeHit(raw: unknown): SearchHit | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const convId = asString(record.conv_id) ?? asString(record.convId);
  const snippet = asString(record.snippet);
  if (!convId || !snippet) return null;
  return {
    convId,
    role: asString(record.role),
    snippet,
    source: asString(record.source),
    title: asString(record.title),
    ts: asString(record.ts),
  };
}

function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(tokens);
}

function formatBytes(bytes: number): string {
  if (bytes >= 1_073_741_824) return `${(bytes / 1_073_741_824).toFixed(1)} GB`;
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`;
  if (bytes >= 1_024) return `${Math.round(bytes / 1_024)} KB`;
  return `${bytes} B`;
}

function relative(iso: string | null): string | null {
  if (!iso) return null;
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return null;
  const minutes = Math.round((Date.now() - then) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function stageLine(job: ImportJob): string {
  if (job.status === "done") {
    return job.counts.factsRetained !== null
      ? `Done — ${job.counts.factsRetained} ${job.counts.factsRetained === 1 ? "memory" : "memories"} retained`
      : "Done";
  }
  if (job.status === "failed") return "Import failed";
  return STAGE_LABELS[job.status] ?? "Working…";
}

function countsLine(job: ImportJob): string | null {
  const { approxTokens, chunksDone, chunksTotal, newConversations, unchangedConversations, updatedConversations } = job.counts;
  const parts: string[] = [];
  const conversationBits = [
    newConversations !== null ? `${newConversations} new` : null,
    updatedConversations !== null ? `${updatedConversations} updated` : null,
    unchangedConversations !== null ? `${unchangedConversations} unchanged` : null,
  ].filter((bit): bit is string => bit !== null);
  if (conversationBits.length > 0) parts.push(`Conversations: ${conversationBits.join(" · ")}`);
  if (approxTokens !== null) parts.push(`~${formatTokens(approxTokens)} tokens`);
  if (chunksTotal !== null && chunksTotal > 0) parts.push(`distilling ${chunksDone ?? 0}/${chunksTotal}`);
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** Progress bar state for a job card.
 *
 * Uploaded/archiving have no numeric total yet, so they render an
 * indeterminate bar; distilling renders chunks_done/chunks_total when known;
 * done renders a full bar. Failed keeps the error message (no bar).
 */
function jobProgress(job: ImportJob): JobProgress {
  if (job.status === "done") return { kind: "determinate", fraction: 1 };
  if (job.status === "distilling" && job.counts.chunksTotal) {
    const fraction = (job.counts.chunksDone ?? 0) / job.counts.chunksTotal;
    return { kind: "determinate", fraction: Math.min(1, Math.max(0, fraction)) };
  }
  if (job.status === "uploaded" || job.status === "archiving" || job.status === "distilling") {
    return { kind: "indeterminate" };
  }
  return null;
}

/** Live distill pipeline: candidates → deduped → retained (mirrored progress). */
function pipelineLine(job: ImportJob): string | null {
  const { candidates, deduped, retained, rejected } = job.counts;
  if (candidates === null && retained === null && rejected === null) return null;
  const parts: string[] = [];
  if (candidates !== null) parts.push(`candidates ${candidates}`);
  if (deduped !== null) parts.push(`deduped ${deduped}`);
  if (retained !== null) parts.push(`retained ${retained}`);
  if (rejected !== null) parts.push(`rejected ${rejected}`);
  return parts.length > 0 ? parts.join(" → ") : null;
}

/** Marker syntax from the archive search: `[` and `]` wrap the matched span. */
function renderSnippet(snippet: string) {
  const parts = snippet.split(/\[([^\]]*)\]/g);
  return parts.map((part, index) =>
    index % 2 === 1 ? <mark key={index}>{part}</mark> : <Fragment key={index}>{part}</Fragment>,
  );
}

/* fetch() exposes no upload progress, so uploads go through XMLHttpRequest.
   One request per dropped file — that is what makes per-file progress and
   per-file jobs possible; the endpoint accepts one or many under `files`. */
function uploadFile(
  file: File,
  sensitivity: SensitivityPolicy,
  onProgress: (fraction: number) => void,
): Promise<{ jobId: string | null }> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("POST", UPLOAD_URL);
    request.responseType = "json";
    request.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) onProgress(event.loaded / event.total);
    };
    request.onload = () => {
      if (request.status >= 200 && request.status < 300) {
        const body = (request.response ?? {}) as { jobId?: unknown };
        resolve({ jobId: asString(body.jobId) });
        return;
      }
      if (request.status === 404 || request.status === 501) {
        reject(new Error("Import isn't available yet — your workspace hasn't picked up this feature."));
        return;
      }
      const message = asString((request.response as { error?: unknown } | null)?.error);
      reject(new Error(message ?? `Upload failed (${request.status}).`));
    };
    request.onerror = () => reject(new Error("Upload failed — check your connection and try again."));
    const form = new FormData();
    form.append("files", file);
    // Advisory: lets the worker apply the policy from the first distill pass.
    form.append("policy", sensitivity);
    request.send(form);
  });
}

export function MemoryWorkspace({
  mirror = null,
  preview = false,
}: {
  /** The owner-only "what Saad remembers" mirror, rendered by the server page
   *  above the import flow — one Memory surface: what is remembered now, and
   *  where more of it can come from. */
  mirror?: ReactNode;
  preview?: boolean;
}) {
  const [jobs, setJobs] = useState<ImportJob[]>([]);
  const [jobsError, setJobsError] = useState<string | null>(null);
  const [jobsLoading, setJobsLoading] = useState(!preview);
  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const [dragging, setDragging] = useState(false);
  const [sensitivity, setSensitivity] = useState<SensitivityPolicy>("strict");
  const [rerunningId, setRerunningId] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [section, setSection] = useState<"current" | "library" | "archive">("current");
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const jobsInFlight = useRef(false);
  const uploadCounter = useRef(0);
  /* Counts drag enters/leaves instead of toggling: dragging over the zone's
     children fires leave/enter pairs that would flicker a boolean. */
  const dragDepth = useRef(0);

  useEffect(() => {
    let stored: string | null = null;
    try { stored = window.localStorage.getItem(SENSITIVITY_KEY); } catch { /* Use the default policy when storage is unavailable. */ }
    // One-time browser-only read (same pattern as the theme in app-shell.tsx);
    // rendering it directly would touch localStorage during SSR.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (stored === "strict" || stored === "personal") setSensitivity(stored);
  }, []);

  const pickSensitivity = (next: SensitivityPolicy) => {
    setSensitivity(next);
    try {
      window.localStorage.setItem(SENSITIVITY_KEY, next);
    } catch {
      // Private mode / full storage — the choice still holds for this visit.
    }
  };

  const refreshJobs = useCallback(async () => {
    if (preview || jobsInFlight.current) return;
    jobsInFlight.current = true;
    setJobsLoading(true);
    try {
      const response = await fetch(JOBS_URL, { headers: { accept: "application/json" } });
      if (!response.ok) throw new Error("Import history could not be loaded. Try again.");
      const data: unknown = await response.json();
      const rows = Array.isArray(data)
        ? data
        : Array.isArray((data as { jobs?: unknown[] })?.jobs)
          ? (data as { jobs: unknown[] }).jobs
          : [];
      setJobs(rows.map(normalizeJob).filter((job): job is ImportJob => job !== null));
      setJobsError(null);
    } catch {
      setJobsError("Import history is unavailable. Your existing memories are still accessible.");
    } finally {
      jobsInFlight.current = false;
      setJobsLoading(false);
    }
  }, [preview]);

  useEffect(() => {
    // Initial load. State updates happen in the async continuation after the
    // fetch resolves — the rule cannot see through the useCallback indirection.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refreshJobs();
  }, [refreshJobs]);

  // Poll fast only while something is actually moving; a settled page is quiet.
  const hasActiveJob = useMemo(
    () => jobs.some((job) => !TERMINAL_STATUSES.has(job.status)),
    [jobs],
  );
  // The hook never stops ticking, so the callback itself stays the gate: an
  // idle tick (and the refresh-on-focus) is a no-op unless a job is moving.
  const jobsPolling = !preview && hasActiveJob;
  useAdaptivePoll(
    () => { if (jobsPolling) void refreshJobs(); },
    { activeMs: 3000, idleMs: 15_000, active: jobsPolling },
  );

  // After an upload lands, nudge a couple of quick refreshes so the new job
  // card appears without waiting for a poll that may not even be running.
  const nudgeJobs = useCallback(() => {
    const first = setTimeout(() => void refreshJobs(), 800);
    const second = setTimeout(() => void refreshJobs(), 2500);
    return () => {
      clearTimeout(first);
      clearTimeout(second);
    };
  }, [refreshJobs]);

  const startUploads = useCallback(
    (files: FileList | File[]) => {
      const list = Array.from(files);
      if (list.length === 0) return;
      for (const file of list) {
        const key = `upload-${++uploadCounter.current}`;
        setUploads((previous) => [
          ...previous,
          { error: null, key, name: file.name, progress: 0, size: file.size, status: "uploading" },
        ]);
        if (preview) {
          // No backend in preview — resolve the row immediately so the flow
          // stays demonstrable without pretending a job exists.
          setUploads((previous) =>
            previous.map((item) =>
              item.key === key
                ? { ...item, error: "Uploads are disabled in UI preview.", status: "error" as const }
                : item,
            ),
          );
          continue;
        }
        uploadFile(file, sensitivity, (fraction) => {
          setUploads((previous) =>
            previous.map((item) => (item.key === key ? { ...item, progress: fraction } : item)),
          );
        })
          .then(() => {
            setUploads((previous) =>
              previous.map((item) =>
                item.key === key ? { ...item, progress: 1, status: "done" as const } : item,
              ),
            );
            nudgeJobs();
            // The job card takes over from here; retire the upload row soon after.
            setTimeout(() => {
              setUploads((previous) => previous.filter((item) => item.key !== key));
            }, 4000);
          })
          .catch((error: unknown) => {
            setUploads((previous) =>
              previous.map((item) =>
                item.key === key
                  ? {
                      ...item,
                      error: error instanceof Error ? error.message : "Upload failed.",
                      status: "error" as const,
                    }
                  : item,
              ),
            );
          });
      }
    },
    [nudgeJobs, preview, sensitivity],
  );

  const rerunDistill = async (jobId: string) => {
    if (rerunningId) return;
    setRerunningId(jobId);
    try {
      const response = await fetch(`${JOBS_URL}/${encodeURIComponent(jobId)}/distill`, {
        body: JSON.stringify({ policy: sensitivity }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      if (!response.ok) {
        const data = (await response.json().catch(() => ({}))) as { error?: string };
        toast.error(data.error ?? "Distillation could not be restarted.");
        return;
      }
      toast.success("Distilling again — memories will refresh in the background.");
      nudgeJobs();
    } catch {
      toast.error("Distillation could not be restarted.");
    } finally {
      setRerunningId(null);
    }
  };

  const openFilePicker = () => fileInputRef.current?.click();

  const showUploads = uploads.length > 0;
  const showJobs = jobs.length > 0;
  // Most recent non-terminal job, surfaced as a header-level progress strip so
  // an active import is visible without scrolling to the job cards.
  const activeJob = useMemo(() => {
    const active = jobs.filter((job) => !TERMINAL_STATUSES.has(job.status));
    active.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
    return active[0] ?? null;
  }, [jobs]);

  return (
    <div className={`page memory-page workspace-page ${styles.memory}`}>
      <WorkspacePageHeader eyebrow="My Saad · Personal" title="Memory" description="The context that makes Saad yours. Review it, refine it, and build on it." actions={<button className="primary-button memory-import-button" onClick={() => setImportOpen(true)} type="button"><Download aria-hidden="true" size={14} /> Import history</button>} />

      {activeJob ? (
        <div className="memory-active-import" data-status={activeJob.status}>
          <div className="memory-active-import-head">
            <span className="memory-active-import-stage">{stageLine(activeJob)}</span>
            {activeJob.source ? (
              <span className="memory-source-badge" data-source={sourceKey(activeJob.source)}>
                {sourceLabel(activeJob.source)}
              </span>
            ) : null}
          </div>
          {(() => {
            const progress = jobProgress(activeJob);
            return progress ? (
              <span className="memory-progress" data-kind={progress.kind} data-status={activeJob.status}>
                <span
                  className="memory-progress-fill"
                  style={
                    progress.kind === "determinate"
                      ? { width: `${Math.round(progress.fraction * 100)}%` }
                      : undefined
                  }
                />
              </span>
            ) : null;
          })()}
          {countsLine(activeJob) ? (
            <div className="memory-active-import-counts">{countsLine(activeJob)}</div>
          ) : null}
        </div>
      ) : null}

      {jobsError ? (
        <div className="panel panel-pad" role="alert">
          <p>{jobsError}</p>
          <button className="ghost-button" disabled={jobsLoading} onClick={() => void refreshJobs()} type="button">{jobsLoading ? "Retrying…" : "Retry import history"}</button>
        </div>
      ) : null}

      <nav className="workspace-tabs" aria-label="Memory sections" role="tablist" onKeyDown={(event) => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
        const current = tabs.indexOf(event.target as HTMLButtonElement);
        if (current < 0) return;
        event.preventDefault();
        const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (current + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
        tabs[next]?.click();
        tabs[next]?.focus();
      }}>
        {([
          ["current", "Current memory", Brain], ["library", "Memory library", Rows3], ["archive", "Conversation archive", MessageSquareText],
        ] as const).map(([value, label, Icon]) => <button aria-selected={section === value} aria-controls={`memory-panel-${value}`} id={`memory-tab-${value}`} role="tab" tabIndex={section === value ? 0 : -1} key={value} type="button" onClick={() => setSection(value)}><Icon size={15} />{label}</button>)}
      </nav>
      {/* Each tab panel is one section: its own head, its toolbar, its content.
          No intro sentence above it — the tab label already names the idea,
          and the panel's own heading carries the one-line description. */}
      <section className="memory-tabpanel" hidden={section !== "current"} role="tabpanel" aria-labelledby="memory-tab-current" id="memory-panel-current">
        {mirror}
      </section>

      <Dialog.Root open={importOpen} onOpenChange={setImportOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="memory-dialog-overlay" />
          <Dialog.Content className="memory-dialog" aria-describedby={undefined}>
            <Dialog.Title className="memory-dialog-title">Import your history</Dialog.Title>
            <p className="memory-dialog-desc">
              Drop an export from ChatGPT, Claude, or Gemini (Google Takeout). Saad archives every
              conversation, then distills what&apos;s worth remembering.
            </p>

      {/* 1 — Drop zone. The whole surface is the button; the export help
          sits below it so the collapsible is not nested inside a clickable. */}
      <section
        aria-label="Upload an AI export"
        className="memory-drop"
        data-dragging={dragging}
        onClick={openFilePicker}
        onDragEnter={(event) => {
          event.preventDefault();
          dragDepth.current += 1;
          setDragging(true);
        }}
        onDragLeave={(event) => {
          event.preventDefault();
          dragDepth.current = Math.max(0, dragDepth.current - 1);
          if (dragDepth.current === 0) setDragging(false);
        }}
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          dragDepth.current = 0;
          setDragging(false);
          startUploads(event.dataTransfer.files);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            openFilePicker();
          }
        }}
        role="button"
        tabIndex={0}
      >
        <span className="memory-drop-icon">
          <CloudUpload aria-hidden="true" size={26} strokeWidth={1.7} />
        </span>
        <span className="memory-drop-title">Drop your AI export here</span>
        <span className="memory-drop-sub">
          ChatGPT, Claude, or Gemini (Google Takeout) — we&apos;ll figure out the rest.
        </span>
        <input
          accept=".zip,application/zip,application/x-zip-compressed"
          hidden
          multiple
          onChange={(event) => {
            if (event.target.files) startUploads(event.target.files);
            event.target.value = "";
          }}
          ref={fileInputRef}
          type="file"
        />
      </section>

      <details className="memory-export-help">
        <summary>How do I export my data?</summary>
        <div className="memory-export-guides">
          <div className="memory-export-guide">
            <span className="memory-source-badge" data-source="chatgpt">ChatGPT</span>
            <p>Settings → Data Controls → Export. The download link arrives by email; drop the zip here.</p>
          </div>
          <div className="memory-export-guide">
            <span className="memory-source-badge" data-source="claude">Claude</span>
            <p>Settings → Privacy → Export data. You&apos;ll get an email with the zip.</p>
          </div>
          <div className="memory-export-guide">
            <span className="memory-source-badge" data-source="gemini">Gemini</span>
            <p>
              takeout.google.com → Deselect all → check My Activity → &ldquo;All activity data
              included&rdquo; → Deselect all → check only Gemini Apps → export as ZIP.
            </p>
            <p className="memory-export-warning">
              <CircleAlert aria-hidden="true" size={13} /> Checking only &ldquo;Gemini&rdquo; without
              &ldquo;My Activity&rdquo; produces a nearly-empty export.
            </p>
          </div>
        </div>
      </details>

      {/* 2 — Uploads in flight, then the job strip the worker drives. */}
      {showUploads ? (
        <div className="memory-uploads">
          {uploads.map((item) => (
            <div className="memory-upload-row" data-status={item.status} key={item.key}>
              <span className="memory-upload-icon">
                {item.status === "uploading" ? (
                  <LoaderCircle aria-hidden="true" className="spin" size={15} />
                ) : item.status === "done" ? (
                  <CircleCheck aria-hidden="true" size={15} />
                ) : (
                  <CircleAlert aria-hidden="true" size={15} />
                )}
              </span>
              <span className="memory-upload-main">
                <span className="memory-upload-name">
                  {item.name} <span className="faint">· {formatBytes(item.size)}</span>
                </span>
                {item.status === "error" ? (
                  <span className="memory-upload-error">{item.error}</span>
                ) : (
                  <span className="memory-progress">
                    <span
                      className="memory-progress-fill"
                      style={{ width: `${Math.round(item.progress * 100)}%` }}
                    />
                  </span>
                )}
              </span>
              <span className="memory-upload-state faint">
                {item.status === "uploading"
                  ? `${Math.round(item.progress * 100)}%`
                  : item.status === "done"
                    ? "Uploaded"
                    : ""}
              </span>
            </div>
          ))}
        </div>
      ) : null}

      {showJobs ? (
        <div className="memory-jobs">
          {jobs.map((job) => {
            const label = sourceLabel(job.source);
            const counts = countsLine(job);
            const when = relative(job.createdAt);
            const progress = jobProgress(job);
            return (
              <article className="panel memory-job" data-status={job.status} key={job.id}>
                <span className="memory-job-icon" data-status={job.status}>
                  {job.status === "done" ? (
                    <Brain aria-hidden="true" size={17} strokeWidth={1.7} />
                  ) : job.status === "failed" ? (
                    <CircleAlert aria-hidden="true" size={17} />
                  ) : (
                    <LoaderCircle aria-hidden="true" className="spin" size={17} />
                  )}
                </span>
                <div className="memory-job-main">
                  <div className="memory-job-head">
                    {label ? (
                      <span className="memory-source-badge" data-source={sourceKey(job.source)}>{label}</span>
                    ) : null}
                    {job.filename ? <span className="memory-job-file">{job.filename}</span> : null}
                    {when ? <span className="faint small">{when}</span> : null}
                  </div>
                  <div className="memory-job-stage">{stageLine(job)}</div>
                  {progress ? (
                    <span className="memory-progress" data-kind={progress.kind} data-status={job.status}>
                      <span
                        className="memory-progress-fill"
                        style={
                          progress.kind === "determinate"
                            ? { width: `${Math.round(progress.fraction * 100)}%` }
                            : undefined
                        }
                      />
                    </span>
                  ) : null}
                  {counts ? <div className="memory-job-counts">{counts}</div> : null}
                  {(() => {
                    const pipeline = pipelineLine(job);
                    return pipeline ? (
                      <div className="memory-job-pipeline">{pipeline}</div>
                    ) : null;
                  })()}
                  {job.status === "failed" && job.error ? (
                    <div className="memory-job-error">{job.error}</div>
                  ) : null}
                </div>
                {TERMINAL_STATUSES.has(job.status) ? (
                  <button
                    className="ghost-button memory-job-rerun"
                    disabled={rerunningId !== null}
                    onClick={() => void rerunDistill(job.id)}
                    title="Distill memories from this archive again"
                    type="button"
                  >
                    {rerunningId === job.id ? (
                      <LoaderCircle aria-hidden="true" className="spin" size={14} />
                    ) : (
                      <RotateCcw aria-hidden="true" size={14} />
                    )}
                    Re-run
                  </button>
                ) : null}
              </article>
            );
          })}
        </div>
      ) : jobsLoading ? (
        <p className="memory-jobs-hint" role="status">Loading import history…</p>
      ) : null}

      {/* 5 — Sensitivity policy: a settings block (title + control on one row,
          the explanation underneath), so the control has something to align to. */}
      <section className="memory-settings">
        <div className="memory-settings-head">
          <div className="memory-settings-title">
            <ShieldCheck aria-hidden="true" size={15} /> Sensitivity policy
          </div>
          <div aria-label="Sensitivity policy" className="ui-segmented" data-size="sm" role="radiogroup">
          <button
            aria-checked={sensitivity === "strict"}
            data-active={sensitivity === "strict"}
            onClick={() => pickSensitivity("strict")}
            role="radio"
            type="button"
          >
            Strict
          </button>
          <button
            aria-checked={sensitivity === "personal"}
            data-active={sensitivity === "personal"}
            onClick={() => pickSensitivity("personal")}
            role="radio"
            type="button"
          >
            Personal
          </button>
          </div>
        </div>
        <p className="memory-settings-line">
          Strict never memorizes identity data (passport, SSN). Personal remembers it but flags
          it, and Saad asks before including it in anything outgoing. Credentials (API keys, seed
          phrases) are always filtered out.
        </p>
      </section>

            <div className="memory-dialog-footer">
              <Dialog.Close className="soft-button" type="button">Done</Dialog.Close>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* 3 — Archive search */}
      <section className="memory-tabpanel" hidden={section !== "archive"} role="tabpanel" aria-labelledby="memory-tab-archive" id="memory-panel-archive">
        <ArchiveSearch active={section === "archive"} preview={preview} />
      </section>

      {/* 4 — Distilled memories */}
      <section className="memory-tabpanel" hidden={section !== "library"} role="tabpanel" aria-labelledby="memory-tab-library" id="memory-panel-library">
        <DistilledMemories active={section === "library"} preview={preview} />
      </section>
    </div>
  );
}

function DistilledMemories({ preview, active = true }: { preview: boolean; active?: boolean }) {
  const [memories, setMemories] = useState<DistilledMemory[]>(() =>
    preview ? PREVIEW_MEMORIES : [],
  );
  // Chip counts describe the whole library, but `memories` holds the current
  // (server-filtered) page — so counting it made every unselected chip read 0
  // the moment a kind was picked. Snapshot the counts from unfiltered loads
  // instead; the list itself stays server-filtered so the 200-row cap keeps
  // applying per kind rather than to a mixed page.
  const [kindCounts, setKindCounts] = useState<{ total: number; byKind: Record<string, number> }>(
    () => ({ total: 0, byKind: {} }),
  );
  const [view, setView] = useState<"graph" | "list">("list");
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<string>("");
  const [windowSize, setWindowSize] = useState({ key: "", count: 24 });
  const [tick, setTick] = useState(0);
  const [mounted, setMounted] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [conversations, setConversations] = useState<Record<string, ConversationView>>({});
  const [loadingSource, setLoadingSource] = useState<string | null>(null);
  const [editing, setEditing] = useState<DistilledMemory | null>(null);
  const [editContent, setEditContent] = useState("");
  const [editKind, setEditKind] = useState("fact");
  const [editImportance, setEditImportance] = useState(1);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  const [showEdges, setShowEdges] = useState(true);
  const [fullConversation, setFullConversation] = useState<ConversationView | null>(null);
  const [fullConversationLoading, setFullConversationLoading] = useState(false);
  const [maskedIds, setMaskedIds] = useState<Set<string>>(() => new Set());
  const [graph, setGraph] = useState<MemoryGraphData | null>(() =>
    preview ? PREVIEW_GRAPH : null,
  );
  const [graphLoading, setGraphLoading] = useState(false);
  const [graphError, setGraphError] = useState(false);
  const [graphRetry, setGraphRetry] = useState(0);
  const [entityDetail, setEntityDetail] = useState<GraphEntity | null>(null);
  const matchingMemories = useMemo(() => preview
    ? memories.filter((memory) => (!kind || memory.kind === kind)
      && (!query.trim() || memory.content.toLowerCase().includes(query.trim().toLowerCase()))
      && (showHidden || memory.status !== "hidden"))
    : memories, [kind, memories, preview, query, showHidden]);
  const memoryPage = useMemo(() => memoryListWindow(matchingMemories, [query.trim(), kind, showHidden], windowSize), [kind, matchingMemories, query, showHidden, windowSize]);

  // Debounced fetch, aborted on stale input (same shape as ArchiveSearch).
  useEffect(() => {
    if (!active || preview) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setLoading(true);
      const params = new URLSearchParams({ limit: "200" });
      if (showHidden) params.set("status", "all");
      if (kind) params.set("kind", kind);
      const trimmed = query.trim();
      if (trimmed) params.set("q", trimmed);
      try {
        const response = await fetch(`${MEMORIES_URL}?${params.toString()}`, {
          headers: { accept: "application/json" },
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (!response.ok) {
          setError(true);
          setMemories([]);
          return;
        }
        const data: unknown = await response.json();
        if (controller.signal.aborted) return;
        const rows = Array.isArray((data as { memories?: unknown[] } | null)?.memories)
          ? (data as { memories: unknown[] }).memories
          : [];
        setMemories(
          rows
            .map((row) => {
              if (!row || typeof row !== "object") return null;
              const record = row as Record<string, unknown>;
              return {
                content: String(record.content ?? ""),
                id: String(record.id ?? ""),
                importance: Number(record.importance ?? 1),
                jobId: typeof record.jobId === "string" ? record.jobId : null,
                kind: String(record.kind ?? "fact"),
                observedAt: typeof record.observedAt === "string" ? record.observedAt : null,
                sensitivity: String(record.sensitivity ?? "none"),
                sourceAnchor: typeof record.sourceAnchor === "string" ? record.sourceAnchor : null,
                sourceType: String(record.sourceType ?? "imported_archive"),
                status: String(record.status ?? "approved"),
                updatedAt: String(record.updatedAt ?? ""),
              };
            })
            .filter((row): row is DistilledMemory => row !== null && row.content.length > 0),
        );
        setError(false);
        // Only an unfiltered, unsearched load describes the whole library.
        if (!kind && !trimmed) {
          const rowsForCount = rows.flatMap((row) => {
            if (!row || typeof row !== "object") return [];
            const value = (row as Record<string, unknown>).kind;
            return [typeof value === "string" ? value : "fact"];
          });
          setKindCounts({
            total: rowsForCount.length,
            byKind: rowsForCount.reduce<Record<string, number>>((counts, value) => {
              const bucket = KIND_LABELS[value] ? value : "other";
              counts[bucket] = (counts[bucket] ?? 0) + 1;
              return counts;
            }, {}),
          });
        }
      } catch {
        if (!controller.signal.aborted) setError(true);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, 300);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [active, kind, preview, query, showHidden, tick]);

  // The entity-relation graph is a separate read; load it once per session
  // (plus whenever the user forces a refresh) and only when the graph view
  // is actually open, so the list view never pays for it.
  useEffect(() => {
    if (!active || preview || view !== "graph" || graph) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setGraphLoading(true);
      setGraphError(false);
      try {
        const response = await fetch("/api/personal/memory-graph", {
          headers: { accept: "application/json" },
          signal: controller.signal,
          cache: "no-store",
        });
        if (!response.ok) throw new Error("Memory graph unavailable");
        const data = (await response.json()) as MemoryGraphData | null;
        if (controller.signal.aborted) return;
        if (!data || !Array.isArray(data.entities)) throw new Error("Invalid memory graph");
        setGraph(data);
      } catch {
        if (!controller.signal.aborted) setGraphError(true);
      } finally {
        if (!controller.signal.aborted) setGraphLoading(false);
      }
    }, 0);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [active, graph, graphRetry, preview, view]);

  // Memories live in the container and can change at any time (imports
  // distilling in the background, edits made in chat). Refresh quietly every
  // 30s so the page stays current without a manual reload; the button below
  // forces an immediate pass. Paused while the tab is hidden and refreshed the
  // moment it becomes visible again.
  useAdaptivePoll(
    () => { if (!preview && active) setTick((value) => value + 1); },
    { activeMs: 30_000, idleMs: 30_000, active: false },
  );

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(MASKED_KEY);
      // eslint-disable-next-line react-hooks/set-state-in-effect
      if (raw) setMaskedIds(new Set(JSON.parse(raw) as string[]));
    } catch {
      // Corrupt/private-mode storage — masking just starts empty.
    }
  }, []);

  // Relative timestamps depend on Date.now(), so computing them during SSR
  // (preview data) would make the server and client render different text and
  // fail hydration. Only render them after mount.
  useEffect(() => {
    const timer = setTimeout(() => setMounted(true), 0);
    return () => clearTimeout(timer);
  }, []);

  const lastUpdated = useMemo(() => {
    if (!mounted) return null;
    let latest: string | null = null;
    for (const memory of memories) {
      if (memory.updatedAt && (!latest || memory.updatedAt > latest)) latest = memory.updatedAt;
    }
    return latest ? relative(latest) : null;
  }, [memories, mounted]);

  const grouped = useMemo(() => {
    const groups = new Map<string, DistilledMemory[]>();
    for (const memory of memoryPage.entries) {
      const key = KIND_LABELS[memory.kind] ? memory.kind : "other";
      const list = groups.get(key) ?? [];
      list.push(memory);
      groups.set(key, list);
    }
    return KIND_ORDER.filter((key) => groups.has(key)).map((key) => ({
      key,
      label: KIND_LABELS[key],
      rows: groups.get(key) ?? [],
    }));
  }, [memoryPage.entries]);

  const expandedMemory = useMemo(
    () => memories.find((memory) => memory.id === expanded) ?? null,
    [expanded, memories],
  );

  const convIdFor = (memory: DistilledMemory): string | null => {
    if (!memory.sourceAnchor) return null;
    const match = memory.sourceAnchor.match(/archive:\/\/([0-9a-fA-F-]{32,40})/);
    return match ? match[1] : null;
  };

  const toggleSource = async (memory: DistilledMemory) => {
    if (expanded === memory.id) {
      setExpanded(null);
      return;
    }
    const convId = convIdFor(memory);
    if (!convId) {
      setExpanded(memory.id);
      return;
    }
    if (conversations[convId]) {
      setExpanded(memory.id);
      return;
    }
    setLoadingSource(memory.id);
    try {
      const response = await fetch(
        `${CONVERSATION_URL}/${encodeURIComponent(convId)}`,
        { headers: { accept: "application/json" } },
      );
      if (!response.ok) throw new Error("unavailable");
      const data: unknown = await response.json();
      const conversation = (data as { conversation?: unknown } | null)?.conversation;
      if (!conversation || typeof conversation !== "object") throw new Error("unavailable");
      const record = conversation as Record<string, unknown>;
      setConversations((previous) => ({
        ...previous,
        [convId]: {
          id: String(record.id ?? convId),
          messages: Array.isArray(record.messages)
            ? (record.messages as unknown[])
                .filter((m): m is Record<string, unknown> => !!m && typeof m === "object")
                .map((m) => ({
                  idx: Number(m.idx ?? 0),
                  role: String(m.role ?? "user"),
                  text: String(m.text ?? ""),
                  ts: String(m.ts ?? ""),
                }))
            : [],
          source: typeof record.source === "string" ? record.source : null,
          title: typeof record.title === "string" ? record.title : null,
        },
      }));
      setExpanded(memory.id);
    } catch {
      toast.error("Source conversation could not be loaded.");
    } finally {
      setLoadingSource(null);
    }
  };

  const openFullConversation = async (memory: DistilledMemory) => {
    const convId = convIdFor(memory);
    if (!convId) return;
    if (conversations[convId]) {
      setFullConversation(conversations[convId]);
      return;
    }
    setFullConversationLoading(true);
    try {
      const response = await fetch(
        `${CONVERSATION_URL}/${encodeURIComponent(convId)}`,
        { headers: { accept: "application/json" } },
      );
      if (!response.ok) throw new Error("unavailable");
      const data: unknown = await response.json();
      const record = (data as { conversation?: unknown } | null)?.conversation as Record<string, unknown> | null;
      if (!record || typeof record !== "object") throw new Error("unavailable");
      const conversation: ConversationView = {
        id: String(record.id ?? convId),
        messages: Array.isArray(record.messages)
          ? (record.messages as unknown[])
              .filter((m): m is Record<string, unknown> => !!m && typeof m === "object")
              .map((m) => ({
                idx: Number(m.idx ?? 0),
                role: String(m.role ?? "user"),
                text: String(m.text ?? ""),
                ts: String(m.ts ?? ""),
              }))
          : [],
        source: typeof record.source === "string" ? record.source : null,
        title: typeof record.title === "string" ? record.title : null,
      };
      setConversations((previous) => ({ ...previous, [convId]: conversation }));
      setFullConversation(conversation);
    } catch {
      setFullConversation({ id: convId, messages: [], source: null, title: null });
    } finally {
      setFullConversationLoading(false);
    }
  };

  const openEdit = (memory: DistilledMemory) => {
    setEditing(memory);
    setEditContent(memory.content);
    setEditKind(KIND_LABELS[memory.kind] ? memory.kind : "other");
    setEditImportance(memory.importance);
  };

  const saveEdit = async () => {
    if (!editing || saving) return;
    const content = editContent.trim();
    if (!content) {
      toast.error("Memory content can't be empty.");
      return;
    }
    setSaving(true);
    try {
      if (preview) {
        setMemories((previous) =>
          previous.map((memory) =>
            memory.id === editing.id
              ? { ...memory, content, kind: editKind, importance: editImportance }
              : memory,
          ),
        );
        toast.success("Memory updated.");
        setEditing(null);
        return;
      }
      const response = await fetch(`${MEMORIES_URL}/${encodeURIComponent(editing.id)}`, {
        body: JSON.stringify({ content, kind: editKind, importance: editImportance }),
        headers: { "content-type": "application/json" },
        method: "PATCH",
      });
      if (!response.ok) {
        const data = (await response.json().catch(() => ({}))) as { error?: string };
        toast.error(data.error ?? "Memory could not be updated.");
        return;
      }
      toast.success("Memory updated.");
      setEditing(null);
      setTick((value) => value + 1);
    } catch {
      toast.error("Memory could not be updated.");
    } finally {
      setSaving(false);
    }
  };

  const removeMemory = async (memory: DistilledMemory) => {
    if (deleting) return;
    if (!window.confirm("Delete this memory? This can't be undone.")) return;
    setDeleting(memory.id);
    try {
      if (preview) {
        setMemories((previous) => previous.filter((item) => item.id !== memory.id));
        toast.success("Memory deleted.");
        if (expanded === memory.id) setExpanded(null);
        return;
      }
      const response = await fetch(`${MEMORIES_URL}/${encodeURIComponent(memory.id)}`, {
        method: "DELETE",
      });
      if (!response.ok) {
        const data = (await response.json().catch(() => ({}))) as { error?: string };
        toast.error(data.error ?? "Memory could not be deleted.");
        return;
      }
      toast.success("Memory deleted.");
      if (expanded === memory.id) setExpanded(null);
      setTick((value) => value + 1);
    } catch {
      toast.error("Memory could not be deleted.");
    } finally {
      setDeleting(null);
    }
  };

  // Hide is a screen-local privacy mask: the text is replaced with dots and
  // the choice persists in localStorage. Nothing is sent to the runtime, so
  // a masked memory still exists and Saad can still recall it.
  const toggleMasked = (memory: DistilledMemory, masked: boolean) => {
    setMaskedIds((previous) => {
      const next = new Set(previous);
      if (masked) next.add(memory.id);
      else next.delete(memory.id);
      try {
        window.localStorage.setItem(MASKED_KEY, JSON.stringify([...next]));
      } catch {
        // Private mode — the mask still applies for this visit.
      }
      return next;
    });
    toast.success(masked ? "Memory masked on this screen." : "Memory shown again.");
  };

  const GRAPH_COLORS: Record<string, string> = {
    decision: "#2f9e6e",
    fact: "#7f8db0",
    other: "#9aa0a6",
    preference: "#c47fd6",
    project: "#4f9ee8",
  };

  return (
    <section className="memory-distilled">
      {/* The kinds (facts, preferences, decisions, projects) are already the
          filter chips below, so the head only says who can see this and when
          it last changed. */}
      <SectionHeader
        actions={!preview ? (
          <button
            className="ghost-button memory-refresh"
            disabled={loading}
            onClick={() => setTick((value) => value + 1)}
            title="Refresh memories now"
            type="button"
          >
            <RefreshCw aria-hidden="true" className={loading ? "spin" : undefined} size={13} />
            Refresh
          </button>
        ) : undefined}
        as="h2"
        count={kindCounts.total || memories.length}
        hint={lastUpdated ? `Private to you · updated ${lastUpdated}` : "Private to you"}
        title="Library"
      />

      <div className="memory-distilled-tools">
        <SearchField
          aria-label="Search distilled memories"
          className="memory-search"
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search memories…"
          type="search"
          value={query}
        />
        <div className="memory-distilled-filters">
        <div aria-label="Memory kind" className="workspace-filters">
          <button
            aria-pressed={kind === ""}
            data-active={kind === ""}
            onClick={() => setKind("")}
            type="button"
          >
            All<small>{kindCounts.total || memories.length}</small>
          </button>
          {KIND_ORDER.map((key) => (
            <button
              aria-pressed={kind === key}
              data-active={kind === key}
              key={key}
              onClick={() => setKind(key)}
              type="button"
            >
              {KIND_LABELS[key]}
              <small>
                {kindCounts.byKind[key]
                  ?? memories.filter((memory) => (KIND_LABELS[memory.kind] ? memory.kind : "other") === key).length}
              </small>
            </button>
          ))}
        </div>
        <div className="memory-hidden-row">
          <button
            aria-pressed={showHidden}
            className="memory-hidden-toggle"
            data-active={showHidden}
            onClick={() => setShowHidden((value) => !value)}
            type="button"
          >
            <Eye aria-hidden="true" size={13} />
            {showHidden ? "Hide hidden" : "Show hidden"}
          </button>
        </div>
        {memories.length > 0 ? (
          <div aria-label="Distilled memory view" className="ui-segmented" data-size="sm" role="radiogroup">
            <button
              aria-checked={view === "list"}
              data-active={view === "list"}
              onClick={() => setView("list")}
              role="radio"
              type="button"
            >
              <Rows3 aria-hidden="true" size={13} />
              List
            </button>
            <button
              aria-checked={view === "graph"}
              data-active={view === "graph"}
              onClick={() => setView("graph")}
              role="radio"
              type="button"
            >
              <Network aria-hidden="true" size={13} />
              Graph
            </button>
          </div>
        ) : null}
        </div>
      </div>

      {error ? (
        <p className="memory-jobs-hint" role="alert">Memories could not be loaded. <button className="ghost-button" onClick={() => setTick((value) => value + 1)} disabled={loading} type="button">Try again</button></p>
      ) : loading && matchingMemories.length === 0 ? (
        <p className="memory-jobs-hint">
          <LoaderCircle aria-hidden="true" className="spin" size={13} /> Loading memories…
        </p>
      ) : matchingMemories.length === 0 ? (
        <div className="ui-empty memory-empty">
          <span className="ui-empty-icon"><Brain aria-hidden="true" /></span>
          <h2 className="ui-empty-title">{query.trim() || kind ? "No memories match" : "A little context goes a long way"}</h2>
          <p className="ui-empty-description">{query.trim() || kind ? "Try different words or browse all kinds of memories." : "Import a conversation archive to collect the useful facts, preferences, and decisions you want Saad to keep."}</p>
          {query.trim() || kind ? <div className="ui-empty-actions"><button className="secondary-button" onClick={() => { setQuery(""); setKind(""); }} type="button">Clear filters</button></div> : null}
        </div>
      ) : view === "graph" ? (
        <div className="memory-graph-wrap">
          <div className="memory-graph-tools">
            <div className="memory-graph-legend">
              {graph && graph.entities.length > 0
                ? ENTITY_LEGEND.map((entry) => (
                  <span className="ui-pill" key={entry.key}>
                    <i style={{ background: entry.color, color: entry.color }} />
                    {entry.label}
                  </span>
                ))
                : KIND_ORDER.map((key) => (
                <span className="ui-pill" key={key}>
                  <i style={{ background: GRAPH_COLORS[key], color: GRAPH_COLORS[key] }} />
                  {KIND_LABELS[key]}
                </span>
                ))}
            </div>
            <span className="faint small">
              {graphLoading
                ? "Loading memory graph…"
                : graph && graph.entities.length > 0
                  ? "Drag to move · scroll to zoom · click a node to see its memories"
                  : "Drag to move · scroll to zoom · click a node to see its source"}
            </span>
            {graph && graph.entities.length > 0 ? (
              <button
                aria-pressed={showEdges}
                className="chip"
                data-active={showEdges || undefined}
                onClick={() => setShowEdges((current) => !current)}
                type="button"
              >
                {showEdges ? "Connections on" : "Connections off"}
              </button>
            ) : null}
          </div>
          {graphError ? <p className="memory-jobs-hint" role="alert">Connections could not be loaded. Showing individual memories. <button className="ghost-button" onClick={() => setGraphRetry((value) => value + 1)} type="button">Retry graph</button></p> : null}
          <MemoryGraph
            graph={graph}
            loading={graphLoading}
            memories={memories}
            onOpenEntity={(entity) => setEntityDetail(entity)}
            onOpenSource={(memory) => void toggleSource(memory)}
            showEdges={showEdges}
          />
          {entityDetail ? (
            <div className="memory-source-view memory-graph-source">
              <div className="memory-entity-head">
                <div>
                  <span className="eyebrow">{entityDetail.type}</span>
                  <h3>{entityDetail.name}</h3>
                  <p className="faint small">
                    {entityDetail.memoryCount} linked {entityDetail.memoryCount === 1 ? "memory" : "memories"}
                    {" · "}{entityDetail.degree} {entityDetail.degree === 1 ? "relation" : "relations"}
                  </p>
                </div>
                <button
                  aria-label="Close entity detail"
                  className="icon-button"
                  onClick={() => setEntityDetail(null)}
                  type="button"
                >
                  <X size={16} />
                </button>
              </div>
              <div className="memory-entity-memories">
                {entityDetail.memoryIds.map((memoryId) => {
                  const memory = memories.find((candidate) => candidate.id === memoryId);
                  if (!memory) return null;
                  return (
                    <button
                      className="memory-entity-memory"
                      key={memory.id}
                      onClick={() => void toggleSource(memory)}
                      type="button"
                    >
                      <span className="faint small">{KIND_LABELS[memory.kind] ?? memory.kind}</span>
                      <span>{memory.content}</span>
                    </button>
                  );
                })}
                {entityDetail.memoryIds.length === 0 ? (
                  <p className="faint">No distilled memories are linked to this entity yet.</p>
                ) : null}
              </div>
            </div>
          ) : null}
          {expandedMemory ? (
            <div className="memory-source-view memory-graph-source">
              <SourceConversation
                conversation={expandedMemory.id ? (convIdFor(expandedMemory) ? conversations[convIdFor(expandedMemory)!] ?? null : null) : null}
                memory={expandedMemory}
                onOpenFull={() => void openFullConversation(expandedMemory)}
              />
            </div>
          ) : null}
        </div>
      ) : (
        <div className="memory-memory-groups">
          {grouped.map((group) => (
            <div className="memory-memory-group" key={group.key}>
              <div className="memory-memory-group-head">
                <span>{group.label}</span>
                <span className="faint small">{group.rows.length}</span>
              </div>
              <div className="memory-memory-grid">
                {group.rows.map((memory) => {
                  const convId = convIdFor(memory);
                  const conversation = convId ? conversations[convId] : null;
                  const open = expanded === memory.id;
                  const masked = maskedIds.has(memory.id);
                  return (
                    <article
                      className="memory-memory-card"
                      data-hidden={memory.status === "hidden"}
                      data-kind={memory.kind}
                      key={memory.id}
                    >
                      <div className="memory-memory-card-head">
                        <StatusDot className="memory-kind-dot" tone={KIND_TONE[memory.kind] ?? "muted"} />
                        {memory.status === "hidden" ? (
                          <span className="memory-hidden-badge">Hidden</span>
                        ) : null}
                        <span
                          aria-label={`importance ${memory.importance} of 3`}
                          className="memory-stars"
                        >
                          {[1, 2, 3].map((level) => (
                            <Star
                              aria-hidden="true"
                              data-filled={level <= memory.importance}
                              key={level}
                              size={12}
                            />
                          ))}
                        </span>
                        {memory.sensitivity !== "none" ? (
                          <span className="memory-sensitivity-badge">{memory.sensitivity}</span>
                        ) : null}
                        {memory.observedAt ? (
                          <span className="faint small">{relative(memory.observedAt)}</span>
                        ) : null}
                      </div>
                      <p className="memory-memory-content" data-masked={masked || undefined}>
                        {masked ? "•".repeat(Math.min(96, memory.content.length)) : memory.content}
                      </p>
                      <div className="memory-memory-card-foot">
                        <span className="faint small">
                          {memory.sourceType === "imported_archive" ? "Imported archive" : memory.sourceType}
                        </span>
                        <div className="memory-card-actions">
                          {convId || open ? (
                            <button
                              className="memory-source-toggle"
                              disabled={loadingSource === memory.id}
                              onClick={() => void toggleSource(memory)}
                              type="button"
                            >
                              {loadingSource === memory.id ? (
                                <LoaderCircle aria-hidden="true" className="spin" size={12} />
                              ) : open ? (
                                <ChevronUp aria-hidden="true" size={12} />
                              ) : (
                                <ChevronDown aria-hidden="true" size={12} />
                              )}
                              {open ? "Hide source" : "View source"}
                            </button>
                          ) : null}
                          <button
                            aria-label="Edit memory"
                            className="memory-card-action"
                            onClick={() => openEdit(memory)}
                            title="Edit"
                            type="button"
                          >
                            <Pencil aria-hidden="true" size={12} />
                          </button>
                          <button
                            aria-label={masked ? "Show memory" : "Hide memory"}
                            className="memory-card-action"
                            onClick={() => toggleMasked(memory, !masked)}
                            title={masked ? "Show" : "Hide"}
                            type="button"
                          >
                            {masked ? <Eye aria-hidden="true" size={12} /> : <EyeOff aria-hidden="true" size={12} />}
                          </button>
                          <button
                            aria-label="Delete memory"
                            className="memory-card-action"
                            data-danger
                            disabled={deleting === memory.id}
                            onClick={() => void removeMemory(memory)}
                            title="Delete"
                            type="button"
                          >
                            {deleting === memory.id ? (
                              <LoaderCircle aria-hidden="true" className="spin" size={12} />
                            ) : (
                              <Trash2 aria-hidden="true" size={12} />
                            )}
                          </button>
                        </div>
                      </div>
                      {open ? (
                        <div className="memory-source-view">
                          <SourceConversation
                            conversation={conversation}
                            memory={memory}
                            onOpenFull={() => void openFullConversation(memory)}
                          />
                        </div>
                      ) : null}
                    </article>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}

      {view === "list" && !error && memoryPage.total > 0 ? <div className={styles.libraryPager}><span>Showing {memoryPage.entries.length} of {memoryPage.total} memories</span>{memoryPage.hasMore ? <button className="secondary-button" type="button" onClick={() => setWindowSize(memoryPage.next)}>Show 24 more</button> : null}</div> : null}

      <Dialog.Root open={editing !== null} onOpenChange={(open) => { if (!open) setEditing(null); }}>
        <Dialog.Portal>
          <Dialog.Overlay className="memory-dialog-overlay" />
          <Dialog.Content className="memory-dialog" aria-describedby={undefined}>
            <Dialog.Title className="memory-dialog-title">Edit memory</Dialog.Title>
            <label className="memory-edit-field">
              <span>Content</span>
              <textarea
                className="memory-edit-textarea"
                maxLength={2000}
                onChange={(event) => setEditContent(event.target.value)}
                rows={4}
                value={editContent}
              />
            </label>
            <div className="memory-edit-field">
              <span>Kind</span>
              <div className="workspace-filters" role="radiogroup">
                {KIND_ORDER.map((key) => (
                  <button
                    aria-checked={editKind === key}
                                        data-active={editKind === key}
                    key={key}
                    onClick={() => setEditKind(key)}
                    role="radio"
                    type="button"
                  >
                    {KIND_LABELS[key]}
                  </button>
                ))}
              </div>
            </div>
            <div className="memory-edit-field">
              <span>Importance</span>
              <div aria-label="Importance" className="memory-edit-stars" role="radiogroup">
                {[1, 2, 3].map((level) => (
                  <button
                    aria-checked={editImportance === level}
                    aria-label={`importance ${level} of 3`}
                    className="memory-edit-star"
                    data-active={editImportance === level}
                    key={level}
                    onClick={() => setEditImportance(level)}
                    role="radio"
                    type="button"
                  >
                    <Star aria-hidden="true" data-filled={level <= editImportance} size={18} />
                  </button>
                ))}
              </div>
            </div>
            <div className="memory-dialog-footer memory-edit-footer">
              <button
                className="ghost-button"
                disabled={saving}
                onClick={() => setEditing(null)}
                type="button"
              >
                Cancel
              </button>
              <button
                className="primary-button"
                disabled={saving}
                onClick={() => void saveEdit()}
                type="button"
              >
                {saving ? <LoaderCircle aria-hidden="true" className="spin" size={14} /> : null}
                Save
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <ConversationDialog
        conversation={fullConversation}
        loading={fullConversationLoading}
        onOpenChange={(open) => { if (!open) setFullConversation(null); }}
        open={fullConversation !== null}
      />
    </section>
  );
}

function SourceConversation({
  conversation,
  memory,
  onOpenFull,
}: {
  conversation: ConversationView | null;
  memory: DistilledMemory;
  onOpenFull?: () => void;
}) {
  const match = memory.sourceAnchor?.match(/archive:\/\/([0-9a-fA-F-]{32,40})/);
  const convId = match ? match[1] : null;
  if (conversation && conversation.messages.length > 0) {
    return (
      <>
        {conversation.title ? (
          <div className="memory-source-title">
            <MessageSquareText aria-hidden="true" size={12} />
            {conversation.title}
          </div>
        ) : null}
        {conversation.messages.slice(0, 8).map((message) => (
          <div
            className="memory-source-message"
            data-role={message.role}
            key={`${message.idx}-${message.role}`}
          >
            <span className="memory-source-role">{message.role}</span>
            <span className="memory-source-text">{message.text}</span>
          </div>
        ))}
        {onOpenFull ? (
          <button className="secondary-button memory-source-open" onClick={onOpenFull} type="button">
            <MessageSquareText aria-hidden="true" size={12} />
            Open full conversation
          </button>
        ) : null}
      </>
    );
  }
  if (convId) {
    return <p className="faint small">Source conversation unavailable.</p>;
  }
  return <p className="faint small">Source anchor: {memory.sourceAnchor}</p>;
}

/** Full-transcript viewer: every message, scrollable, in a dialog. */
function ConversationDialog({
  conversation,
  loading,
  onOpenChange,
  open,
}: {
  conversation: ConversationView | null;
  loading: boolean;
  onOpenChange: (open: boolean) => void;
  open: boolean;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="memory-dialog-overlay" />
        <Dialog.Content className="conversation-dialog" aria-describedby={undefined}>
          <div className="conversation-dialog-head">
            <div className="conversation-dialog-title-wrap">
              <Dialog.Title className="conversation-dialog-title">
                {conversation?.title ?? "Conversation"}
              </Dialog.Title>
              <span className="faint small">
                {conversation
                  ? `${conversation.messages.length} ${conversation.messages.length === 1 ? "message" : "messages"}`
                    + (conversation.source ? ` · ${sourceLabel(conversation.source) ?? conversation.source}` : "")
                  : ""}
              </span>
            </div>
            <Dialog.Close aria-label="Close conversation" className="icon-button" type="button">
              <X size={17} />
            </Dialog.Close>
          </div>
          <div className="conversation-dialog-body">
            {loading ? (
              <p className="faint"><LoaderCircle aria-hidden="true" className="spin" size={14} /> Loading conversation…</p>
            ) : conversation ? (
              conversation.messages.map((message) => (
                <div
                  className="memory-source-message"
                  data-role={message.role}
                  key={`${message.idx}-${message.role}`}
                >
                  <span className="memory-source-role">
                    {message.role}
                    {message.ts ? <em>{relative(message.ts)}</em> : null}
                  </span>
                  <span className="memory-source-text">{message.text}</span>
                </div>
              ))
            ) : (
              <p className="faint small">This conversation could not be loaded.</p>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function ArchiveSearch({ preview, active = true }: { preview: boolean; active?: boolean }) {
  const [query, setQuery] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [results, setResults] = useState<SearchHit[]>([]);
  const [state, setState] = useState<"idle" | "loading" | "done" | "unavailable" | "error">("idle");
  const [fullConversation, setFullConversation] = useState<ConversationView | null>(null);
  const [fullConversationLoading, setFullConversationLoading] = useState(false);

  // Debounce keystrokes; abort stale requests so a slow response can never
  // overwrite the results of a newer query. Every state update lives inside
  // the timer callback (never the effect body), so typing does not trigger a
  // synchronous cascading render.
  useEffect(() => {
    if (!active) return;
    const trimmed = query.trim();
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      if (trimmed.length < 2) {
        setResults([]);
        setState("idle");
        return;
      }
      if (preview) {
        setResults([]);
        setState("done");
        return;
      }
      setState("loading");
      try {
        const response = await fetch(`${SEARCH_URL}?q=${encodeURIComponent(trimmed)}`, {
          headers: { accept: "application/json" },
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (response.status === 501 || response.status === 404) {
          setResults([]);
          setState("unavailable");
          return;
        }
        if (!response.ok) {
          setState("error");
          return;
        }
        const data: unknown = await response.json();
        if (controller.signal.aborted) return;
        const rows = Array.isArray(data)
          ? data
          : Array.isArray((data as { results?: unknown[] })?.results)
            ? (data as { results: unknown[] }).results
            : [];
        setResults(rows.map(normalizeHit).filter((hit): hit is SearchHit => hit !== null));
        setState("done");
      } catch {
        if (!controller.signal.aborted) setState("error");
      }
    }, 350);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [active, attempt, preview, query]);

  const openConversation = async (convId: string) => {
    setFullConversationLoading(true);
    try {
      const response = await fetch(
        `${CONVERSATION_URL}/${encodeURIComponent(convId)}`,
        { headers: { accept: "application/json" } },
      );
      if (!response.ok) throw new Error("unavailable");
      const data: unknown = await response.json();
      const record = (data as { conversation?: unknown } | null)?.conversation as Record<string, unknown> | null;
      if (!record || typeof record !== "object") throw new Error("unavailable");
      setFullConversation({
        id: String(record.id ?? convId),
        messages: Array.isArray(record.messages)
          ? (record.messages as unknown[])
              .filter((m): m is Record<string, unknown> => !!m && typeof m === "object")
              .map((m) => ({
                idx: Number(m.idx ?? 0),
                role: String(m.role ?? "user"),
                text: String(m.text ?? ""),
                ts: String(m.ts ?? ""),
              }))
          : [],
        source: typeof record.source === "string" ? record.source : null,
        title: typeof record.title === "string" ? record.title : null,
      });
    } catch {
      setFullConversation({ id: convId, messages: [], source: null, title: null });
    } finally {
      setFullConversationLoading(false);
    }
  };

  return (
    <section className="memory-archive">
      {/* Importing lives in the page header ("Import history" opens the same
          dialog), so this head carries no second import button. */}
      <SectionHeader
        as="h2"
        count={state === "done" && results.length > 0 ? results.length : undefined}
        hint="Every imported conversation, searchable."
        title="Archive"
      />
      <Toolbar>
        <div className="ui-search memory-search">
          <Search aria-hidden="true" />
          <input
            aria-label="Search your archive"
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search your archive…"
            type="search"
            value={query}
          />
          {state === "loading" ? <LoaderCircle aria-hidden="true" className="spin" size={15} /> : null}
        </div>
      </Toolbar>

      {state === "unavailable" ? (
        <p className="memory-search-note">
          Archive search will be available once your runtime picks up the import.
        </p>
      ) : state === "error" ? (
        <p className="memory-search-note" role="alert">Search is unavailable. <button className="ghost-button" type="button" onClick={() => setAttempt((value) => value + 1)}>Try again</button></p>
      ) : state === "done" && results.length === 0 ? (
        <p className="memory-search-note">No matches in your archive.</p>
      ) : results.length > 0 ? (
        <ul className="memory-results">
          {results.map((hit, index) => (
            <li
              aria-label={`Open conversation ${hit.title ?? hit.convId}`}
              className="memory-result"
              key={`${hit.convId}-${index}`}
              onClick={() => void openConversation(hit.convId)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  void openConversation(hit.convId);
                }
              }}
              role="button"
              tabIndex={0}
            >
              <div className="memory-result-head">
                <span className="memory-source-badge" data-source={sourceKey(hit.source)}>
                  {sourceLabel(hit.source) ?? "Archive"}
                </span>
                <span className="memory-result-title">{hit.title ?? "Untitled conversation"}</span>
                <span className="faint small">
                  {[hit.role, relative(hit.ts)].filter(Boolean).join(" · ")}
                </span>
              </div>
              <p className="memory-snippet">{renderSnippet(hit.snippet)}</p>
            </li>
          ))}
        </ul>
      ) : state === "idle" ? <div className="ui-empty memory-empty"><span className="ui-empty-icon"><MessageSquareText aria-hidden="true" /></span><h2 className="ui-empty-title">Find the conversation behind it</h2><p className="ui-empty-description">Search a person, a project, or a phrase from your imported ChatGPT, Claude, and Gemini conversations.</p></div> : null}

      <ConversationDialog
        conversation={fullConversation}
        loading={fullConversationLoading}
        onOpenChange={(open) => { if (!open) setFullConversation(null); }}
        open={fullConversation !== null}
      />
    </section>
  );
}
