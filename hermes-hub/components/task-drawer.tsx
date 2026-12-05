"use client";

import { initialTaskTab } from "@/lib/hermes/board-sections";
import { SwarmProgress } from "@/components/swarm-progress";

import * as Dialog from "@radix-ui/react-dialog";
import {
  Archive, Building2, CircleAlert, CircleCheck, CircleDot, Copy, Download, File, FileCode2,
  FileJson, FileSpreadsheet, FileText, Globe, Image as ImageIcon, LoaderCircle, Paperclip, Pause,
  RotateCcw, Send, Sparkles, Trash2, Users, X,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Note, Pill, SelectField, StatusDot, TextAreaField } from "@/components/ui";
import { useAdaptivePoll } from "@/components/use-adaptive-poll";
import { ChatMarkdown } from "@/components/chat-markdown";
import {
  BLOCK_LABELS, StatusIcon, agentLabel, formatBytes, formatTotalDuration, relative, runDuration,
  taskTime, taskKey, nativeReviewActions, type TaskAction, type TaskOpOptions,
} from "@/components/task-board-shared";
import { TaskAttachmentViewer, triggerDownload, type ViewingAttachment } from "@/components/task-attachment-viewer";
import { presenceStripLine, type AgentStatus } from "@/lib/hermes/agent-presence";
import { ATTACHMENT_MAX_INLINE_BYTES, attachmentKind, type AttachmentViewer } from "@/lib/hermes/attachment-kind";
import { resultSnippet, runOutcome } from "@/lib/hermes/board-sections";
import {
  KANBAN_EVENT_LABELS, KANBAN_STATUS_LABELS, TASK_ORIGIN_LABELS, taskOrigin,
  type KanbanAssignee, type KanbanComment, type KanbanDetail, type KanbanEvent, type KanbanTask,
  type TaskAttachment,
} from "@/lib/hermes/kanban-types";

/**
 * The task drawer: one card's result, attachments, run history, thread and
 * timeline. Loaded on demand by the board (next/dynamic) because it carries
 * the markdown renderer, the highlighter and the attachment viewers — none
 * of which the board itself needs to paint.
 */

function AttachmentIcon({ viewer }: { viewer: AttachmentViewer }) {
  if (viewer === "image") return <ImageIcon size={16} />;
  if (viewer === "table") return <FileSpreadsheet size={16} />;
  if (viewer === "json") return <FileJson size={16} />;
  if (viewer === "code") return <FileCode2 size={16} />;
  if (viewer === "html") return <Globe size={16} />;
  if (viewer === "download") return <File size={16} />;
  return <FileText size={16} />;
}

const KNOWN_TOOLS = [
  "terminal", "read_file", "write_file", "execute_code", "patch", "process",
  "memory", "search_files", "session_search", "skill_manage", "skill_view",
  "skills_list", "todo", "text_to_speech", "web_search", "web_extract", "web_fetch",
  "mcp__exa__web_search_exa", "mcp__exa__web_fetch_exa",
  "delegate_task", "browser", "curl", "kanban_show", "kanban_complete",
  "kanban_heartbeat", "kanban_attach", "kanban_comment",
];

/** Best-effort list of tools a worker touched, scraped from its log tail.
 *  The worker log is plain agent prose, so we scan for known tool names
 *  instead of parsing a structured event line. */
function extractTools(logTail: string | null): string[] {
  if (!logTail) return [];
  const lower = logTail.toLowerCase();
  // Whole-token match: "browser" inside "the browser tab" is a tool, "memory"
  // inside "memory pressure" is not — the old substring scan chipped both.
  return KNOWN_TOOLS.filter((name) => {
    const escaped = name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^a-z0-9_])${escaped}($|[^a-z0-9_])`).test(lower);
  }).slice(0, 12);
}

const METADATA_LINK_KEYS = new Set(["links", "sources_consulted", "sources", "urls", "source_urls"]);

function humanizeKey(key: string): string {
  return key.replace(/[_-]/g, " ");
}

function isUrl(value: unknown): value is string {
  return typeof value === "string" && /^https?:\/\//.test(value);
}

/** Sorts a run's structured metadata into what the Facts block can show:
 *  clickable links, bulleted lists, and tidy scalar rows. */
function metadataFacts(metadata: Record<string, unknown>) {
  const links: Array<{ label: string; url: string }> = [];
  const lists: Array<{ key: string; items: string[] }> = [];
  const facts: Array<{ key: string; value: string }> = [];

  for (const [key, value] of Object.entries(metadata)) {
    if (Array.isArray(value)) {
      if (METADATA_LINK_KEYS.has(key) || value.every(isUrl)) {
        value.forEach((item, index) => {
          if (typeof item === "string" && isUrl(item)) {
            links.push({ label: key === "links" ? `link ${index + 1}` : key, url: item });
          } else if (item && typeof item === "object") {
            const entry = item as Record<string, unknown>;
            const url = entry.url;
            if (typeof url === "string" && isUrl(url)) {
              const label = typeof entry.number !== "undefined"
                ? `${String(entry.type ?? "link")} #${String(entry.number)}`
                : String(entry.type ?? key);
              links.push({ label, url });
            }
          }
        });
      } else {
        const items = value.filter((item): item is string => typeof item === "string").slice(0, 8);
        if (items.length > 0) lists.push({ key, items });
      }
    } else if (isUrl(value)) {
      links.push({ label: key, url: value });
    } else if (value !== null && value !== undefined && value !== "") {
      facts.push({ key, value: String(value).slice(0, 140) });
    }
  }
  return { links, lists, facts };
}

/** True when the Facts block would show anything — the label only renders
 *  when it has something underneath it. */
function hasMetadataFacts(metadata: Record<string, unknown>): boolean {
  const { links, lists, facts } = metadataFacts(metadata);
  return links.length + lists.length + facts.length > 0;
}

/** Renders a run's structured metadata as human facts — not raw JSON chips. */
function MetadataFacts({ metadata }: { metadata: Record<string, unknown> }) {
  const { links, lists, facts } = metadataFacts(metadata);
  if (links.length === 0 && lists.length === 0 && facts.length === 0) return null;
  return (
    <div className="task-metadata-facts">
      {links.length > 0 ? (
        <div className="task-metadata-links">
          {links.map((link, index) => (
            <a className="task-meta-link" href={link.url} key={`${link.label}-${index}`} rel="noreferrer noopener" target="_blank">
              {link.label} ↗
            </a>
          ))}
        </div>
      ) : null}
      {lists.length > 0 ? (
        <div className="task-metadata-lists">
          {lists.map((list) => (
            <div className="task-meta-list" key={list.key}>
              <span className="task-meta-list-label">{humanizeKey(list.key)}</span>
              <ul>
                {list.items.map((item, index) => (
                  <li key={`${item}-${index}`}>{item}</li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      ) : null}
      {facts.length > 0 ? (
        <div className="task-metadata-facts-grid">
          {facts.map((fact) => (
            <span className="task-meta-fact" key={fact.key}>
              <span className="task-meta-fact-label">{humanizeKey(fact.key)}</span>
              <span className="task-meta-fact-value">{fact.value}</span>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

type DrawerTab = "result" | "activity" | "thread" | "timeline";
const DRAWER_TABS: DrawerTab[] = ["result", "activity", "thread", "timeline"];
const tabId = (key: DrawerTab) => `task-drawer-tab-${key}`;
const panelId = (key: DrawerTab) => `task-drawer-panel-${key}`;

/** Arrow keys walk the tab strip (wrapping), Home/End jump to the ends; the
 *  focus follows the selection, as a tablist is expected to. */
function nextTabFor(key: string, current: DrawerTab): DrawerTab | null {
  const index = DRAWER_TABS.indexOf(current);
  if (key === "ArrowRight") return DRAWER_TABS[(index + 1) % DRAWER_TABS.length];
  if (key === "ArrowLeft") return DRAWER_TABS[(index - 1 + DRAWER_TABS.length) % DRAWER_TABS.length];
  if (key === "Home") return DRAWER_TABS[0];
  if (key === "End") return DRAWER_TABS[DRAWER_TABS.length - 1];
  return null;
}

export default function TaskDrawer({
  task, titles, assignees, runtimeLabel, onClose, onActed, onRunOp, pendingAction = null, actionError = null, siblings = [], onOpenSibling, boardTasks = [],
}: {
  task: KanbanTask;
  boardTasks?: KanbanTask[];
  titles?: Map<string, string>;
  assignees: KanbanAssignee[];
  runtimeLabel?: string | null;
  onClose: () => void;
  onActed: (message: string) => void;
  onRunOp: (task: KanbanTask, action: TaskAction, opts?: TaskOpOptions) => Promise<string | null>;
  pendingAction?: TaskAction | null;
  actionError?: string | null;
  /** Earlier cards of the same recurring job, newest first (routines only). */
  siblings?: KanbanTask[];
  onOpenSibling?: (task: KanbanTask) => void;
}) {
  const [detail, setDetail] = useState<KanbanDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailLoading, setDetailLoading] = useState(true);
  const detailReading = useRef(false);
  // Office presence for the card's assignee, joined into the detail response.
  const [presence, setPresence] = useState<{ status: AgentStatus; summary: string } | null>(null);
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState<null | TaskAction>(null);
  const [error, setError] = useState<string | null>(null);
  const [reviewer, setReviewer] = useState("");
  const [reviewNote, setReviewNote] = useState("");
  const reviewActions = nativeReviewActions(task, detail);
  const [reassignTo, setReassignTo] = useState(task.assignee ?? "");
  const [tab, setTab] = useState<DrawerTab>(() => initialTaskTab(task));
  // The spec opens by itself while the card is still ahead of its result and
  // folds once there is a result to read instead.
  const [specOpen, setSpecOpen] = useState<boolean | null>(null);
  const [copied, setCopied] = useState(false);
  const [viewing, setViewing] = useState<ViewingAttachment | null>(null);
  // Delete asks twice inside the button itself instead of a browser confirm.
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [opening, setOpening] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadNote, setUploadNote] = useState<string | null>(null);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);

  const loadDetail = useCallback(async () => {
    if (detailReading.current) return;
    detailReading.current = true;
    try {
      const params = new URLSearchParams({ runtimeId: task.runtimeId, board: task.board ?? "default" });
      if (task.assignee) params.set("assignee", task.assignee);
      const response = await fetch(
        `/api/tasks/${encodeURIComponent(task.id)}?${params}`,
        { headers: { accept: "application/json" } },
      );
      if (!response.ok) {
        const data = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(data.error ?? "Task details could not be loaded.");
      }
      const data = (await response.json()) as {
        detail?: KanbanDetail;
        presence?: { status: AgentStatus; summary: string } | null;
      };
      if (data.detail && (data.detail.board ?? "default") !== (task.board ?? "default")) throw new Error("The task detail belongs to a different board.");
      if (!data.detail) throw new Error("Task details are not available yet.");
      setDetail(data.detail);
      setDetailError(null);
      setPresence(data.presence ?? null);
    } catch (failure) {
      setDetailError(failure instanceof Error ? failure.message : "Task details could not be loaded.");
    } finally {
      detailReading.current = false;
      setDetailLoading(false);
    }
  }, [task.id, task.runtimeId, task.assignee, task.board]);

  useEffect(() => {
    // Immediate read on open and again whenever the card changes status, so a
    // running -> done flip does not wait out a full poll interval.
    const first = setTimeout(() => void loadDetail(), 0);
    return () => clearTimeout(first);
  }, [loadDetail, task.status]);

  // Live cards refresh faster so the log tail and events stay current; paused
  // while the tab is hidden.
  useAdaptivePoll(
    () => void loadDetail(),
    { activeMs: 8000, idleMs: 15_000, active: task.status === "running" },
  );

  const act = async (action: TaskAction, opts: TaskOpOptions = {}) => {
    if (!task || busy || pendingAction) return;
    if (action === "delete" && !confirmingDelete) {
      setConfirmingDelete(true);
      return;
    }
    setConfirmingDelete(false);
    setBusy(action);
    setError(null);
    const message = await onRunOp(task, action, opts);
    if (message) {
      setError(message);
      setBusy(null);
      return;
    }
    if (action === "comment") setComment("");

    setBusy(null);
    onActed(action === "delete"
      ? "Deletion requested. Waiting for the runtime to confirm."
      : "Action queued. Waiting for the runtime to confirm.");
  };

  const when = taskTime(task);
  // "<Agent> is working — <summary>": live office presence for the assignee.
  // The helper hides it under any settled status, so a stale snapshot never
  // narrates next to a finished card.
  const presenceLine = task.assignee && presence
    ? presenceStripLine(agentLabel(task.assignee), presence.status, presence.summary)
    : null;
  // The drawer's detail read (`kanban show --json`) is the authoritative edge
  // source; the board row's copy covers the first render before it lands.
  const depParents = detail?.parents?.length ? detail.parents : task.parents ?? [];
  const depChildren = detail?.children?.length ? detail.children : task.children ?? [];
  const runtimeAssignees = assignees.filter((entry) => entry.runtimeId === task.runtimeId);
  const latestCompleted = detail?.runs.find(
    (run) => run.outcome === "completed" || run.status === "completed" || run.status === "done",
  ) ?? null;
  // Hermes hands the deliverable over in the run's summary, and only some
  // workers also populate the card-level result. Never show "No result" while
  // the latest completed run carries the answer.
  const baseResult = task.result || task.latestSummary || latestCompleted?.summary || null;
  // Some workers (the fintech digest is the standing example) post the full
  // deliverable as a task-thread comment and leave the card result as a short
  // pointer ("full text in comment #27"). When the result looks like a
  // breadcrumb rather than the answer, surface the latest comment instead so
  // the Result tab actually shows the deliverable.
  const threadComments = detail?.comments ?? [];
  const latestComment = threadComments.length
    ? threadComments.reduce((latest, comment) =>
        (comment.createdAt ?? "") > (latest.createdAt ?? "") ? comment : latest)
    : null;
  const baseResultLength = (baseResult ?? "").trim().length;
  // A pointer result is short (a few hundred chars); a real deliverable
  // comment is orders of magnitude longer. Require both a large absolute
  // size and a big ratio so a legitimately terse result is never replaced.
  const commentIsDeliverable =
    latestComment !== null
    && latestComment.body.trim().length >= 500
    && latestComment.body.trim().length > baseResultLength * 4;
  const displayResult = commentIsDeliverable ? latestComment.body : baseResult;
  // Why a finished card has nothing to show. The runtime's protocol says a
  // run must end by completing or blocking its card; when it exits without
  // either, the event stream carries the reason and the Result tab should
  // say so instead of a blank "No result".
  const endedBadly = (() => {
    const events = detail?.events ?? [];
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const kind = events[index].kind;
      if (kind === "protocol_violation") return "The worker exited without completing or blocking the card, so its output was discarded.";
      if (kind === "spawn_failed") return "The worker could not start. Check the runtime's health.";
      if (kind === "gave_up") return "The runtime gave up after repeated failures.";
      if (kind === "completed" || kind === "claimed") return null;
    }
    return null;
  })();
  const heartbeatNote = (() => {
    if (!detail) return null;
    for (let index = detail.events.length - 1; index >= 0; index -= 1) {
      const event = detail.events[index];
      const note = event.payload?.note;
      if (event.kind === "heartbeat" && typeof note === "string" && note.trim()) return note.trim();
    }
    return null;
  })();
  const heartbeatNotes = (detail?.events ?? [])
    .filter(
      (event) => event.kind === "heartbeat"
        && typeof event.payload?.note === "string"
        && event.payload.note.trim().length > 0,
    )
    .slice(-5)
    .map((event) => ({ note: String(event.payload?.note), at: event.createdAt }));
  const liveTools = extractTools(detail?.logTail ?? null);
  const totalRunSeconds = useMemo(() => {
    let total = 0;
    for (const run of detail?.runs ?? []) {
      if (!run.startedAt || !run.finishedAt) continue;
      const duration = (Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 1000;
      if (Number.isFinite(duration) && duration > 0) total += duration;
    }
    return total;
  }, [detail?.runs]);
  const runSummary = (() => {
    const runs = detail?.runs ?? [];
    if (runs.length === 0) return "No runs yet";
    const counts = new Map<string, number>();
    for (const run of runs) {
      const key = run.outcome || run.status || "unknown";
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const parts = [...counts.entries()]
      .map(([key, count]) => `${count} ${key}`)
      .sort((left, right) => {
        const a = Number.parseInt(left, 10);
        const b = Number.parseInt(right, 10);
        return b - a;
      });
    return `${runs.length} run${runs.length === 1 ? "" : "s"} · ${parts.join(" · ")}`;
  })();
  const copyResult = async () => {
    if (!displayResult) return;
    try {
      await navigator.clipboard.writeText(displayResult);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard may be unavailable; the result is still on screen.
    }
  };
  const uploadFiles = async (files: FileList | null) => {
    if (!files || files.length === 0 || uploading) return;
    setUploading(true);
    setUploadNote(null);
    setError(null);
    try {
      const form = new FormData();
      for (const file of Array.from(files).slice(0, 10)) form.append("file", file, file.name);
      const response = await fetch(
        `/api/tasks/${encodeURIComponent(task.id)}/attachments?runtimeId=${encodeURIComponent(task.runtimeId)}&board=${encodeURIComponent(task.board ?? "default")}`,
        { method: "POST", body: form },
      );
      const data = (await response.json().catch(() => ({}))) as { attached?: string[]; rejected?: Array<{ name: string; error: string }>; error?: string };
      if (!response.ok && !data.attached?.length) {
        setError(data.error ?? data.rejected?.[0]?.error ?? "The upload could not be completed.");
        return;
      }
      const okCount = data.attached?.length ?? 0;
      const bad = data.rejected ?? [];
      setUploadNote(
        `${okCount} file${okCount === 1 ? "" : "s"} attached${bad.length ? `; ${bad.map((entry) => `${entry.name}: ${entry.error}`).join("; ")}` : ""}.`,
      );
      onActed(okCount ? "Attached. The card refreshes in a moment." : "Nothing attached.");
    } catch {
      setError("The upload could not be completed.");
    } finally {
      setUploading(false);
      if (uploadInputRef.current) uploadInputRef.current.value = "";
    }
  };
  const attachmentHref = (name: string, download = false) =>
    `/api/tasks/${encodeURIComponent(task.id)}/attachments/${encodeURIComponent(name)}`
    + `?runtimeId=${encodeURIComponent(task.runtimeId)}&board=${encodeURIComponent(task.board ?? "default")}${download ? "&download=1" : ""}`;
  const downloadAttachment = (attachment: TaskAttachment) => {
    triggerDownload(attachmentHref(attachment.name, true), attachment.name);
  };
  // Every kind opens in the reading pane except the ones a browser cannot
  // show (docx, xlsx, zip…), which download straight away. Text-like kinds
  // are fetched here; images and PDFs render from their URL.
  const openAttachment = async (attachment: TaskAttachment) => {
    const kind = attachmentKind(attachment.name);
    const href = attachmentHref(attachment.name);
    if (kind.viewer === "download") {
      downloadAttachment(attachment);
      return;
    }
    if (!kind.textual) {
      // Images, PDFs and Office files render from their URL (Office via the
      // route's PDF preview, with a download fallback inside the pane).
      setViewing({ name: attachment.name, size: attachment.size, kind, href, content: null });
      return;
    }
    if (attachment.size > ATTACHMENT_MAX_INLINE_BYTES) {
      setError(`${attachment.name} is too large to open here (${formatBytes(attachment.size)}); downloading it instead.`);
      downloadAttachment(attachment);
      return;
    }
    setOpening(attachment.name);
    setError(null);
    try {
      const response = await fetch(href);
      if (!response.ok) {
        const data = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error ?? "Attachment unavailable.");
      }
      setViewing({ name: attachment.name, size: attachment.size, kind, href, content: await response.text() });
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : "Attachment unavailable.");
    } finally {
      setOpening(null);
    }
  };
  const actions: Array<{ action: TaskAction; label: string; icon: ReactNode; show: boolean; danger?: boolean }> = [
    { action: "request-review", label: "Request review", icon: <Users size={15} />, show: reviewActions.request },
    { action: "request-changes", label: "Request changes", icon: <RotateCcw size={15} />, show: reviewActions.changes },
    { action: "reopen-review", label: "Return for changes", icon: <RotateCcw size={15} />, show: reviewActions.reopen },
    { action: "specify", label: "Specify", icon: <Sparkles size={15} />, show: task.status === "triage" },
    { action: "promote", label: "To ready", icon: <RotateCcw size={15} />, show: task.status === "todo" || task.status === "triage" },
    { action: "unblock", label: "Unblock", icon: <RotateCcw size={15} />, show: task.status === "blocked" || task.status === "scheduled" },
    { action: "block", label: "Block", icon: <CircleAlert size={15} />, show: ["triage", "todo", "ready", "scheduled"].includes(task.status) },
    { action: "reclaim", label: "Stop", icon: <Pause size={15} />, show: task.status === "running" },
    { action: "complete", label: "Complete", icon: <CircleCheck size={15} />, show: !["done", "archived", "running", "unknown"].includes(task.status) },
    { action: "archive", label: "Archive", icon: <Archive size={15} />, show: task.status !== "archived" && task.status !== "unknown" },
    { action: "delete", label: confirmingDelete ? "Confirm delete" : task.status === "running" ? "Stop and delete" : "Delete", icon: <Trash2 size={15} />, show: task.status !== "unknown", danger: true },
  ];

  return (
    <>
    <Dialog.Root defaultOpen onOpenChange={(open) => { if (!open) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog-content task-drawer" aria-describedby={undefined}>
          {task ? (
            <>
              <div className="task-drawer-head">
                <span className="task-status" data-status={task.status}><StatusIcon status={task.status} /></span>
                <div className="task-drawer-heading">
                  <Dialog.Title className="task-drawer-title">{task.title}</Dialog.Title>
                  <div className="task-drawer-sub">
                    {task.status === "unknown" ? `Unrecognized state: ${task.nativeStatus ?? "unknown"}` : task.swarmPlanning ? "Plan created" : KANBAN_STATUS_LABELS[task.status]}
                    {task.assignee ? ` · ${agentLabel(task.assignee)}` : " · Unassigned"}
                    {runtimeLabel ? ` · ${runtimeLabel}` : ""}
                    {taskOrigin(task) ? ` · ${TASK_ORIGIN_LABELS[taskOrigin(task)!]}` : ""}
                    {task.priority > 0 ? ` · priority ${task.priority}` : ""}
                    {when ? ` · ${when}` : ""}
                  </div>
                </div>
                <Dialog.Close asChild>
                  <button aria-label="Close" className="icon-button" type="button"><X size={17} /></button>
                </Dialog.Close>
              </div>

              {presenceLine ? (
                <Note className="task-drawer-presence" icon={<StatusDot tone="info" live />}>{presenceLine}</Note>
              ) : null}

              {task.status === "blocked" && (task.blockKind || task.blockReason) ? (
                <Note className="task-drawer-block" tone={task.blockKind === "dependency" ? "info" : "attention"} icon={<CircleAlert aria-hidden="true" />}>
                  <strong>{task.blockKind ? BLOCK_LABELS[task.blockKind] ?? task.blockKind : "Blocked"}</strong>
                  {task.blockReason ? <span> — {task.blockReason}</span> : null}
                </Note>
              ) : null}

              {depParents.length > 0 || depChildren.length > 0 ? (
                <div className="task-drawer-sub">
                  {depParents.length > 0 ? (
                    <span>
                      {task.status === "blocked" && task.blockKind === "dependency"
                        ? "Waiting on: " : "Depends on: "}
                      {depParents.map((id) => titles?.get(taskKey({ ...task, id })) ?? id).join(", ")}
                    </span>
                  ) : null}
                  {depParents.length > 0 && depChildren.length > 0 ? " · " : ""}
                  {depChildren.length > 0 ? (
                    <span>
                      Subtasks: {depChildren.map((id) => titles?.get(taskKey({ ...task, id })) ?? id).join(", ")}
                    </span>
                  ) : null}
                </div>
              ) : null}

              {detail?.body ? (
                <details
                  className="task-spec"
                  open={specOpen ?? !(task.status === "done" || task.status === "archived")}
                  onToggle={(event) => setSpecOpen((event.currentTarget as HTMLDetailsElement).open)}
                >
                  <summary className="task-spec-summary">
                    <span className="task-drawer-label">Spec</span>
                    <span className="faint small">what the card was asked to do</span>
                  </summary>
                  <div className="task-spec-body"><ChatMarkdown content={detail.body} /></div>
                </details>
              ) : null}

              {detailLoading ? <p className="task-operation-status" role="status"><LoaderCircle className="spin" size={14} /> Loading task details…</p> : null}
              {detailError ? <p className="task-form-error" role="status">{detailError} <button type="button" className="task-inline-link" onClick={() => void loadDetail()}>Retry</button></p> : null}
              {pendingAction ? <p className="task-operation-status" role="status"><LoaderCircle className="spin" size={14} /> {pendingAction === "delete" ? "Deleting task" : "Updating task"} — waiting for the runtime. You can close this panel.</p> : null}
              {error || actionError ? <p className="task-form-error" role="alert">{error ?? actionError}</p> : null}
              {confirmingDelete ? (
                <p className="task-form-error" role="alert">
                  {task.status === "running" ? "The running worker will be stopped. " : ""}
                  This permanently deletes the task and its history. Click Confirm delete to continue, or{" "}
                  <button className="task-inline-link" type="button" onClick={() => setConfirmingDelete(false)}>keep it</button>.
                </p>
              ) : null}

              {reviewActions.request ? <SelectField label="Reviewer" aria-label="Choose reviewer" value={reviewer} onChange={(event) => setReviewer(event.target.value)} disabled={busy !== null || pendingAction !== null}>
                <option value="">Choose a reviewer</option>
                {runtimeAssignees.filter((entry) => entry.name !== "none").map((entry) => <option key={entry.name} value={entry.name}>{agentLabel(entry.name)}</option>)}
              </SelectField> : null}
              {reviewActions.request || reviewActions.changes || reviewActions.reopen ? <TextAreaField aria-label="Review note" placeholder={reviewActions.request ? "Review summary (optional)" : "Explain the requested changes"} value={reviewNote} onChange={(event) => setReviewNote(event.target.value)} rows={2} maxLength={8000} disabled={busy !== null || pendingAction !== null} /> : null}
              <div className="task-drawer-actions">
                {actions.filter((entry) => entry.show).map((entry) => (
                  <button
                    className={
                      entry.danger ? "ghost-button task-danger-button"
                        : entry.action === "archive" ? "ghost-button"
                        : entry.action === "complete" ? "primary-button"
                          : "secondary-button"
                    }
                    type="button"
                    disabled={busy !== null || pendingAction !== null || (entry.action === "request-review" && !reviewer) || (["request-changes", "reopen-review"].includes(entry.action) && !reviewNote.trim())}
                    key={entry.action}
                    onClick={() => void act(entry.action, entry.action === "request-review" ? { assignee: reviewer, text: reviewNote.trim() || undefined } : ["request-changes", "reopen-review"].includes(entry.action) ? { text: reviewNote.trim() } : entry.action === "block" ? { text: comment.trim() || undefined } : {})}
                  >
                    {busy === entry.action ? <LoaderCircle className="spin" size={15} /> : entry.icon} {entry.label}
                  </button>
                ))}
                {task.assignee ? (
                  <Link
                    className="secondary-button"
                    href={`/office?focus=${encodeURIComponent(task.assignee)}`}
                    title="Find this task's agent at their desk in the 3D office"
                  >
                    <Building2 size={15} /> View in office
                  </Link>
                ) : null}
              </div>

              {/* The tab strip sits right above what it switches; the panel
                  below it is the part that scrolls. */}
              <div
                className="task-drawer-tabs ui-segmented"
                data-stretch="true"
                role="tablist"
                aria-label="Task details"
                onKeyDown={(event) => {
                  const next = nextTabFor(event.key, tab);
                  if (!next) return;
                  event.preventDefault();
                  setTab(next);
                  document.getElementById(tabId(next))?.focus();
                }}
              >
                {([
                  { key: "result", label: task.swarmPlanning ? "Planning record" : "Result" },
                  { key: "activity", label: "Activity", count: detail?.runs.length },
                  { key: "thread", label: "Thread", count: detail?.comments.length },
                  { key: "timeline", label: "Timeline" },
                ] as Array<{ key: DrawerTab; label: string; count?: number }>).map((entry) => (
                  <button
                    aria-controls={panelId(entry.key)}
                    aria-selected={tab === entry.key}
                    className="task-drawer-tab"
                    data-active={tab === entry.key || undefined}
                    id={tabId(entry.key)}
                    key={entry.key}
                    role="tab"
                    tabIndex={tab === entry.key ? 0 : -1}
                    type="button"
                    onClick={() => setTab(entry.key)}
                  >
                    {entry.label}
                    {entry.count ? <small className="task-tab-count" data-tab-count="">{entry.count}</small> : null}
                  </button>
                ))}
              </div>

              <div className="task-drawer-content">
              <SwarmProgress root={task} comments={detail?.comments ?? []} tasks={boardTasks} />
              {tab === "result" ? (
                <div aria-labelledby={tabId("result")} className="task-tab-panel" id={panelId("result")} role="tabpanel" tabIndex={0}>
                  {task.status === "running" ? (
                    <div className="task-result-progress">
                      <div className="task-result-progress-head">
                        <LoaderCircle className="spin" size={15} />
                        <strong>Working on it now…</strong>
                        {when ? <span className="faint">{when}</span> : null}
                      </div>
                      {heartbeatNote ? (
                        <Note tone="info" className="task-result-note">“{heartbeatNote}”</Note>
                      ) : null}
                      {detail?.logTail ? <pre className="task-log-tail">{detail.logTail}</pre> : null}
                    </div>
                  ) : task.status === "blocked" ? (
                    <div className="task-result-empty" data-tone="attention">
                      <CircleAlert size={18} />
                      <div>
                        <strong>{task.blockKind === "needs_input" ? "Your input is needed" : "Waiting"}</strong>
                        <span>{task.blockReason ?? BLOCK_LABELS[task.blockKind ?? ""] ?? "The runtime has paused this task. Check Activity for the latest details."}</span>
                      </div>
                      {task.lastFailureError ? <div className="task-error">{task.lastFailureError}</div> : null}
                    </div>
                  ) : displayResult ? (
                    <div className="task-result-card">
                      <div className="task-result-head">
                        <span className="task-drawer-label">Result</span>
                        {!task.result && latestCompleted && !commentIsDeliverable
                          ? <span className="faint small">from the latest run</span> : null}
                        {commentIsDeliverable
                          ? <span className="faint small">full text from the task thread</span> : null}
                        <button className="task-copy-button" type="button" onClick={() => void copyResult()}>
                          {copied ? <CircleCheck size={13} /> : <Copy size={13} />}
                          {copied ? "Copied" : "Copy"}
                        </button>
                      </div>
                      {latestCompleted ? (
                        <p className="task-run-agent">
                          {task.swarmPlanning ? "Plan created in" : "Completed by"} {runtimeLabel ?? "runtime"}
                          {" · "}
                          {latestCompleted.profile ?? task.assignee ?? "default"}
                        </p>
                      ) : null}
                      <div className="task-result-body"><ChatMarkdown content={displayResult} /></div>
                      {task.status === "done" && taskOrigin(task) === "slack" ? (
                        <p className="task-drawer-waiting">Also posted to your Slack thread.</p>
                      ) : null}
                    </div>
                  ) : (
                    <div className="task-result-empty">
                      <CircleDot size={18} />
                      <div>
                        <strong>{detailLoading ? "Loading result…" : task.status === "done" ? "No result" : "No result yet"}</strong>
                        <span>
                          {endedBadly
                            ? endedBadly
                            : task.status === "done"
                              ? "The worker ended without a summary."
                              : task.status === "archived" ? "This card was archived." : "This card has not produced output."}
                        </span>
                      </div>
                      {task.lastFailureError ? <div className="task-error">{task.lastFailureError}</div> : null}
                    </div>
                  )}
                  {task.attachments.length > 0 || task.status !== "archived" ? (
                    <div className="task-attachments">
                      <div className="task-attachments-head">
                        <span className="task-drawer-label">Attachments{task.attachments.length ? ` · ${task.attachments.length}` : ""}</span>
                        <label className="soft-button task-attach-button" data-busy={uploading || undefined}>
                          {uploading ? <LoaderCircle className="spin" size={13} /> : <Paperclip size={13} />}
                          {uploading ? "Uploading…" : "Attach files"}
                          <input
                            accept="*/*"
                            className="visually-hidden"
                            disabled={uploading}
                            multiple
                            onChange={(event) => void uploadFiles(event.target.files)}
                            ref={uploadInputRef}
                            type="file"
                          />
                        </label>
                      </div>
                      {uploadNote ? <p className="faint small task-attach-note" role="status">{uploadNote}</p> : null}
                      {task.attachments.length === 0 ? (
                        <p className="task-section-empty">No files yet. Attach a brief, a dataset or a screenshot for the agent, or wait for its deliverables.</p>
                      ) : null}
                      {task.attachments.map((attachment) => {
                        const kind = attachmentKind(attachment.name);
                        const hint = kind.viewer === "download" ? "downloads" : "opens here";
                        return (
                          <div className="task-attachment-card" data-viewer={kind.viewer} key={attachment.name}>
                            <button
                              className="task-attachment-open"
                              disabled={opening === attachment.name}
                              onClick={() => void openAttachment(attachment)}
                              type="button"
                            >
                              <span className="task-attachment-icon"><AttachmentIcon viewer={kind.viewer} /></span>
                              <span className="task-attachment-info">
                                <span className="task-attachment-name">
                                  <Pill className="task-attachment-badge">{kind.label}</Pill>
                                  {attachment.name}
                                </span>
                                <span className="faint small">
                                  {formatBytes(attachment.size)}
                                  {attachment.modifiedAt ? ` · ${relative(attachment.modifiedAt)}` : ""}
                                  {" · "}{opening === attachment.name ? "opening…" : hint}
                                </span>
                              </span>
                            </button>
                            <button
                              aria-label={`Download ${attachment.name}`}
                              className="icon-button task-attachment-download"
                              onClick={() => downloadAttachment(attachment)}
                              title="Download"
                              type="button"
                            >
                              <Download size={14} />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  ) : null}
                  {siblings.length > 0 ? (
                    <div className="task-siblings">
                      <span className="task-drawer-label">
                        Earlier runs · {siblings.length}
                      </span>
                      <div className="ui-well">
                        <ol className="task-sibling-list ui-tile-list">
                          {siblings.slice(0, 14).map((run) => {
                            const outcome = runOutcome(run);
                            const snippet = resultSnippet(run.result ?? run.latestSummary, 90);
                            return (
                              <li key={run.id}>
                                <button
                                  className="task-sibling ui-tile"
                                  data-size="sm"
                                  data-outcome={outcome}
                                  disabled={!onOpenSibling}
                                  onClick={() => onOpenSibling?.(run)}
                                  type="button"
                                >
                                  <span className="ui-tile-leading" data-tone="bare">
                                    <StatusDot tone={outcome === "ok" ? "positive" : outcome === "failed" ? "attention" : outcome === "live" ? "info" : "muted"} live={outcome === "live"} />
                                  </span>
                                  <span className="ui-tile-body">
                                    <span className="task-sibling-text">
                                      {run.status === "blocked" ? run.blockReason ?? "Blocked"
                                        : run.lastFailureError && outcome === "failed" ? run.lastFailureError
                                          : snippet ?? KANBAN_STATUS_LABELS[run.status]}
                                    </span>
                                  </span>
                                  <span className="ui-tile-trailing" data-stack="true">
                                    <span className="task-sibling-when">{relative(run.completedAt ?? run.startedAt ?? run.createdAt) ?? "—"}</span>
                                    {run.attachments.length > 0 ? <span className="faint small">{run.attachments.length} file{run.attachments.length > 1 ? "s" : ""}</span> : null}
                                  </span>
                                </button>
                              </li>
                            );
                          })}
                        </ol>
                      </div>
                      {siblings.length > 14 ? <p className="faint small">{siblings.length - 14} older runs are on the board under Archived or further back.</p> : null}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {tab === "activity" ? (
                <div aria-labelledby={tabId("activity")} className="task-tab-panel" id={panelId("activity")} role="tabpanel" tabIndex={0}>
                  {task.status === "running" ? (
                    <div className="task-drawer-section">
                      <div className="task-drawer-label">Live</div>
                      {heartbeatNotes.length === 0 && liveTools.length === 0 && !detail?.logTail ? (
                        <p className="task-drawer-waiting">The worker is running — progress will stream in here.</p>
                      ) : null}
                      {heartbeatNotes.length > 0 ? (
                        <ol className="task-heartbeats">
                          {heartbeatNotes.map((entry, index) => (
                            <li className="task-heartbeat" key={`${entry.at}-${index}`}>
                              <span className="task-heartbeat-note">“{entry.note}”</span>
                              {entry.at ? <span className="faint small">{relative(entry.at)}</span> : null}
                            </li>
                          ))}
                        </ol>
                      ) : null}
                      {liveTools.length > 0 ? (
                        <div className="task-run-metadata">
                          {liveTools.map((name) => (
                            <Pill className="task-run-meta-chip" mono key={name}>{name}</Pill>
                          ))}
                        </div>
                      ) : null}
                      {detail?.logTail ? (
                        <details className="task-live-log">
                          <summary>Live log</summary>
                          <pre className="task-log-tail">{detail.logTail}</pre>
                        </details>
                      ) : null}
                    </div>
                  ) : null}
                  {detail && detail.runs.length > 0 ? (
                    <>
                      <p className="task-run-summary-line">{runSummary}</p>
                      {task.lastFailureError ? (
                        <div className="task-drawer-section">
                          <div className="task-drawer-label">
                            Last error{task.consecutiveFailures > 0 ? ` · ${task.consecutiveFailures} attempt${task.consecutiveFailures === 1 ? "" : "s"}` : ""}
                          </div>
                          <div className="task-error">{task.lastFailureError}</div>
                        </div>
                      ) : null}
                      <details className="task-runs-details" open>
                        <summary>Run history</summary>
                        <div className="task-runs">
                          {detail.runs.map((run) => (
                            <div className="task-run" data-state={run.status} key={run.runRef}>
                              <div className="task-run-head">
                                <StatusDot tone={
                                  ["done", "completed", "success", "succeeded"].includes(run.status) ? "positive"
                                    : ["failed", "error"].includes(run.status) ? "attention"
                                      : run.status === "running" ? "info" : "muted"
                                } live={run.status === "running"} />
                                <Pill className="task-run-ref" mono>#{run.runRef}</Pill>
                                <span className="task-run-status">
                                  {run.status}
                                  {run.outcome && run.outcome !== run.status ? ` · ${run.outcome}` : ""}
                                </span>
                                {runDuration(run) ? (
                                  <span className="faint small">{runDuration(run)}</span>
                                ) : null}
                              </div>
                              {run.error ? <div className="task-run-error">{run.error}</div> : null}
                              {run.summary ? (
                                <div className="task-run-summary">
                                  <ChatMarkdown content={run.summary} />
                                </div>
                              ) : null}
                            </div>
                          ))}
                        </div>
                      </details>
                      {latestCompleted?.metadata && hasMetadataFacts(latestCompleted.metadata) ? (
                        <div className="task-drawer-section">
                          <div className="task-drawer-label">Facts</div>
                          <MetadataFacts metadata={latestCompleted.metadata} />
                        </div>
                      ) : null}
                    </>
                  ) : null}
                </div>
              ) : null}

              {tab === "thread" ? (
                <div aria-labelledby={tabId("thread")} className="task-tab-panel" id={panelId("thread")} role="tabpanel" tabIndex={0}>
                  {detail && detail.comments.length > 0 ? (
                    <div className="task-comments">
                      {detail.comments.map((comment, index) => (
                        <CommentRow comment={comment} key={`${comment.author}-${comment.createdAt}-${index}`} />
                      ))}
                    </div>
                  ) : (
                    <p className="task-drawer-waiting">No comments yet.</p>
                  )}
                  <form
                    className="task-drawer-comment"
                    onSubmit={(event) => { event.preventDefault(); if (comment.trim()) void act("comment", { text: comment.trim() }); }}
                  >
                    <TextAreaField
                      className="task-comment-field"
                      aria-label="Add a comment"
                      placeholder={["triage", "todo", "ready", "scheduled"].includes(task.status) ? "Add a comment, or the reason before you block… ⌘↵ to send" : "Add a comment… ⌘↵ to send"}
                      rows={2}
                      value={comment}
                      maxLength={8000}
                      onChange={(event) => setComment(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && comment.trim()) {
                          event.preventDefault();
                          void act("comment", { text: comment.trim() });
                        }
                      }}
                    />
                    <button className="icon-button" type="submit" aria-label="Send comment" disabled={!comment.trim() || busy !== null}>
                      {busy === "comment" ? <LoaderCircle className="spin" size={16} /> : <Send size={16} />}
                    </button>
                  </form>
                </div>
              ) : null}

              {tab === "timeline" ? (
                <div aria-labelledby={tabId("timeline")} className="task-tab-panel" id={panelId("timeline")} role="tabpanel" tabIndex={0}>
                  {detail && detail.runs.length > 0 ? (
                    <p className="task-run-summary-line">
                      {detail.runs.length} run{detail.runs.length === 1 ? "" : "s"} · total run time{" "}
                      {formatTotalDuration(totalRunSeconds)}
                    </p>
                  ) : null}
                  {detail && detail.events.length > 0 ? (
                    <ol className="task-events">
                      {detail.events.slice(-60).map((event, index) => (
                        <EventRow event={event} key={`${event.kind}-${event.createdAt}-${index}`} />
                      ))}
                    </ol>
                  ) : (
                    <p className="task-drawer-waiting">No events yet.</p>
                  )}
                </div>
              ) : null}

              {task.status !== "unknown" && runtimeAssignees.length > 1 ? (
                <div className="task-drawer-reassign">
                  <SelectField
                    label="Assign to"
                    size="sm"
                    className="task-drawer-reassign-field"
                    value={reassignTo}
                    disabled={busy !== null || pendingAction !== null}
                    onChange={(event) => setReassignTo(event.target.value)}
                    aria-label="Reassign to"
                  >
                    {runtimeAssignees.map((entry) => (
                      <option key={entry.name} value={entry.name}>{agentLabel(entry.name)}</option>
                    ))}
                    {runtimeAssignees.some((entry) => entry.name !== "none") ? <option value="none">Unassign</option> : null}
                  </SelectField>
                  <button
                    className="ghost-button"
                    type="button"
                    disabled={busy !== null || !reassignTo || reassignTo === task.assignee}
                    onClick={() => void act("reassign", { assignee: reassignTo })}
                  >
                    {busy === "reassign" ? <LoaderCircle className="spin" size={15} /> : <Users size={15} />} Reassign
                  </button>
                </div>
              ) : null}
              </div>
            </>
          ) : null}
        {viewing ? <TaskAttachmentViewer viewing={viewing} onClose={() => setViewing(null)} /> : null}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
    </>
  );
}

function EventRow({ event }: { event: KanbanEvent }) {
  const label = KANBAN_EVENT_LABELS[event.kind] ?? event.kind;
  const payload = event.payload;
  const detailText = useMemo(() => {
    if (!payload || typeof payload !== "object") return null;
    const summary = (payload as Record<string, unknown>).summary;
    if (typeof summary === "string" && summary) return summary.slice(0, 160);
    const reason = (payload as Record<string, unknown>).reason;
    if (typeof reason === "string" && reason) return reason.slice(0, 160);
    const profile = (payload as Record<string, unknown>).profile;
    if (typeof profile === "string" && profile) return `worker ${profile}`;
    const author = (payload as Record<string, unknown>).author;
    if (typeof author === "string" && author) return `by ${author}`;
    const error = (payload as Record<string, unknown>).error;
    if (typeof error === "string" && error) return error.slice(0, 160);
    return null;
  }, [payload]);
  return (
    <li className="task-event" data-kind={event.kind}>
      <span className="task-event-dot" aria-hidden="true" />
      <span className="task-event-body">
        <span className="task-event-label">{label}</span>
        {detailText ? <span className="task-event-detail">{detailText}</span> : null}
        {event.runId !== null ? <span className="faint small">run #{event.runId}</span> : null}
        {event.createdAt ? <span className="faint small">{relative(event.createdAt)}</span> : null}
      </span>
    </li>
  );
}

function CommentRow({ comment }: { comment: KanbanComment }) {
  return (
    <div className="task-comment">
      <div className="task-comment-head">
        <span className="task-comment-author">{comment.author ?? "Agent"}</span>
        {comment.createdAt ? <span className="faint small">{relative(comment.createdAt)}</span> : null}
      </div>
      <div className="task-comment-body"><ChatMarkdown content={comment.body} /></div>
    </div>
  );
}
