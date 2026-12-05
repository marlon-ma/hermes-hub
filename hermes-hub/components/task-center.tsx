"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { Archive, CircleAlert, CircleCheck, Clock, LoaderCircle, Plus, Repeat2, RotateCcw, Search, X } from "lucide-react";
import dynamic from "next/dynamic";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { WorkspacePageHeader } from "@/components/workspace-page";
import { EmptyState, FieldStack, Note, SelectField, StatusDot, TextAreaField, TextField, TileList } from "@/components/ui";
import { useAdaptivePoll } from "@/components/use-adaptive-poll";
import { boardFreshness } from "@/lib/hermes/board-freshness";
import { useBoardStream } from "@/components/use-board-stream";
import { SwarmQueueStatus } from "@/components/swarm-queue-status";
import { TaskSuggestions } from "@/components/task-suggestions";
import { InboxCard, NeedsYouRow, TaskSection } from "@/components/task-inbox";
import { RoutineRow } from "@/components/task-routines";
import { agentLabel, relative, taskKey, type TaskAction, type TaskOpOptions } from "@/components/task-board-shared";
import { isTaskWaiting, needsPerson, sectionize } from "@/lib/hermes/board-sections";
import { readTaskOperationStatuses } from "@/lib/hermes/task-operation-status";
import {
  type KanbanAssignee, type KanbanBoard, type KanbanTask, type TaskRuntime,
} from "@/lib/hermes/kanban-types";

// The drawer carries the markdown renderer and the attachment viewers; load
// it the first time a card is opened rather than on every board paint.
const TaskDrawer = dynamic(() => import("@/components/task-drawer"), {
  ssr: false,
  loading: () => (
    <div className="task-drawer-loading" role="status" aria-live="polite">
      <LoaderCircle className="spin" size={16} /> Opening…
    </div>
  ),
});
const RoutinesWorkspace = dynamic(() => import("@/components/routines-workspace").then((module) => module.RoutinesWorkspace), { ssr: false, loading: () => <p className="task-empty" role="status">Opening routines…</p> });
const SwarmDialog = dynamic(() => import("@/components/swarm-dialog"), { ssr: false });

/**
 * The task board, read as an inbox. Top to bottom: what needs a person, what
 * just finished, what is in flight, and the recurring jobs as a ledger of
 * their own. Tasks are read live from each runtime's container through the
 * worker bridge and written back through the op queue; the drawer (its own
 * chunk) shows a card's result, attachments, runs, thread and timeline.
 */

const LAST_SEEN_KEY = "hub.tasks.lastSeenAt";

export type TaskCenterHeading = { eyebrow?: string; title: string; description?: ReactNode };

type Toast = { text: string; tone: "success" | "error" };
type PendingTaskAction = { opId: string; action: TaskAction; title: string; at: number };
type TaskView = "all" | "active" | "finished" | "routines";

const DEFAULT_HEADING: TaskCenterHeading = {
  title: "Tasks",
  description: (
    <>
      Track work, review results, and keep your agents moving.
    </>
  ),
};

/** "2 tasks finished" / "1 task needs you": what changed between two reads
 *  of the board, for the polite live region. Empty when nothing new landed. */
function boardChangeAnnouncement(previous: KanbanTask[], next: KanbanTask[]): string {
  const before = new Map(previous.map((task) => [taskKey(task), task]));
  let finished = 0;
  let needs = 0;
  for (const task of next) {
    const prior = before.get(taskKey(task));
    if (task.status === "done" && !task.swarmPlanning && prior?.status !== "done") finished += 1;
    if (needsPerson(task) && !(prior && needsPerson(prior))) needs += 1;
  }
  const parts: string[] = [];
  if (finished) parts.push(`${finished} task${finished === 1 ? "" : "s"} finished`);
  if (needs) parts.push(`${needs} task${needs === 1 ? "" : "s"} need${needs === 1 ? "s" : ""} you`);
  return parts.join(", ");
}

export function TaskCenter({
  initialBoard,
  initialRuntimes,
  kanbanHealth = null,
  initialShowArchived = false,
  lockedAssignee = null,
  initialFocusTaskId = null,
  initialFocusRuntimeId = null,
  heading,
  embedded = false,
}: {
  initialBoard: KanbanBoard;
  initialRuntimes: TaskRuntime[];
  /** 'permission_repair_required' when the runtime's kanban dir is unwritable. */
  kanbanHealth?: string | null;
  /** Start in the archived view (set from /tasks?includeArchived=1). */
  initialShowArchived?: boolean;
  /** Scope the board to one agent (the per-agent Tasks page). The assignee
   *  chips are hidden and new tasks are pre-assigned to this agent. */
  lockedAssignee?: string | null;
  /** From /tasks?task=<id> (an office "Open in Hub" deep link): open this
   *  task's drawer on load when it exists in the initial board payload. */
  initialFocusTaskId?: string | null;
  initialFocusRuntimeId?: string | null;
  /** The page header this board renders (one H1 per page). Omit for the
   *  default Tasks header; pass `false` when the surrounding page owns the
   *  heading entirely (the New-task button then moves into the toolbar). */
  heading?: TaskCenterHeading | false;
  /** Rendered inside another page: no `.page` wrapper of its own. */
  embedded?: boolean;
}) {
  const boardScope = initialBoard.board ?? "default";
  const router = useRouter();
  const [boardChoices, setBoardChoices] = useState<Array<{ slug: string; name: string; runtimeIds: string[] }>>([{ slug: boardScope, name: boardScope === "default" ? "Default" : boardScope, runtimeIds: [] }]);
  const [boardsError, setBoardsError] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/tasks/boards", { cache: "no-store", signal: controller.signal }).then(async (response) => {
      const data = await response.json() as { available?: boolean; boards?: Array<{ slug: string; name: string; runtimeIds: string[] }> };
      if (!response.ok || !data.available || !Array.isArray(data.boards)) throw new Error("Boards are unavailable.");
      if (!controller.signal.aborted) { setBoardChoices(data.boards); setBoardsError(null); }
    }).catch(() => { if (!controller.signal.aborted) setBoardsError("Boards could not be loaded."); });
    return () => controller.abort();
  }, []);
  function chooseBoard(value: string) {
    if (value === boardScope) return;
    const url = new URL(window.location.href);
    if (value === "default") url.searchParams.delete("board"); else url.searchParams.set("board", value);
    url.searchParams.delete("task");
    router.push(`${url.pathname}${url.search}`);
  }
  const [board, setBoard] = useState(initialBoard);
  const [runtimes, setRuntimes] = useState(initialRuntimes);
  const [assignees, setAssignees] = useState<KanbanAssignee[]>([]);
  const [showArchived, setShowArchived] = useState(initialShowArchived);
  const [offset, setOffset] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(() => {
    if (!initialFocusTaskId) return null;
    const matches = initialBoard.tasks.filter(
      (task) => (task.id === initialFocusTaskId || taskKey(task) === initialFocusTaskId)
        && (!initialFocusRuntimeId || task.runtimeId === initialFocusRuntimeId),
    );
    return matches.length === 1 ? taskKey(matches[0]) : null;
  });
  const [composerOpen, setComposerOpen] = useState(false);
  const [swarmOpen, setSwarmOpen] = useState(false);
  const [swarmRequests,setSwarmRequests]=useState<Array<{opId:string;runtimeId:string}>>([]);
  const [toast, setToast] = useState<Toast | null>(null);
  // What the last poll changed, read out by the live region below the board.
  const [announcement, setAnnouncement] = useState("");
  // The last poll's failure, if any. The board keeps showing its last good
  // snapshot; this just says so instead of pretending it is live.
  const [boardError, setBoardError] = useState<string | null>(
    () => (initialBoard.available ? null : initialBoard.message ?? "The runtime worker did not answer."),
  );
  const [lastGoodAt, setLastGoodAt] = useState<string | null>(initialBoard.syncedAt);
  const [assigneeFilter, setAssigneeFilter] = useState<string | null>(lockedAssignee);
  // Board split by runtime (2026-08-08): default to the personal board so
  // company work does not crowd out My Saad; "All" shows both.
  const [runtimeFilter, setRuntimeFilter] = useState<string | null>(
    () => initialFocusRuntimeId && runtimes.some(runtime => runtime.runtimeId === initialFocusRuntimeId)
      ? initialFocusRuntimeId : boardScope === "default" ? runtimes.find((runtime) => runtime.workspaceMode === "personal")?.runtimeId ?? null : null,
  );
  const [search, setSearch] = useState("");
  const [routineSelection, setRoutineSelection] = useState<string | null>(null);
  const searchParams = useSearchParams();
  const requestedView = searchParams.get("view");
  const view: TaskView = requestedView === "active" || requestedView === "finished" || requestedView === "routines" ? requestedView : "all";
  const setView = (next: TaskView) => {
    const url = new URL(window.location.href);
    if (next === "all") url.searchParams.delete("view");
    else url.searchParams.set("view", next);
    if (url.href === window.location.href) return;
    // Passing Next's internal history state makes it skip useSearchParams
    // synchronization. A native app-owned write lets Next preserve that state.
    window.history.pushState(null, "", `${url.pathname}${url.search}${url.hash}`);
  };
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadingArchive, setLoadingArchive] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);
  const [operationError, setOperationError] = useState<string | null>(null);
  const [actionErrors, setActionErrors] = useState<Map<string, string>>(new Map());
  const [moving, setMoving] = useState<Set<string>>(new Set());
  // Keep cards visible until the worker confirms the operation. A queued
  // delete must never look successful while it can still fail in the runtime.
  const [pending, setPending] = useState<Map<string, PendingTaskAction>>(new Map());
  const submittingOps = useRef(new Set<string>());
  const [archivingDone, setArchivingDone] = useState(false);
  // Archive-all asks inline (the button swaps for a yes/keep pair), not via window.confirm.
  const [confirmingArchiveAll, setConfirmingArchiveAll] = useState(false);
  // "New since you last looked": the timestamp of the previous visit, read
  // once on mount and advanced only when the tab is hidden or the page goes
  // away — not on unmount, or a client-side navigation would mark
  // everything as seen.
  // Storage is read after hydration so the server and first client render
  // agree even when a previous visit is already stored in this browser.
  const [lastSeenAt, setLastSeenAt] = useState(0);
  const boardRuntimes = boardScope === "default" ? runtimes : runtimes.filter((runtime) => boardChoices.find((choice) => choice.slug === boardScope)?.runtimeIds.includes(runtime.runtimeId));
  const canCreate = boardRuntimes.length > 0;
  const inFlight = useRef(false);
  const confirmedDeletes = useRef(new Set<string>());
  const viewGeneration = useRef(0);
  const loadMoreRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  // Two shortcuts, both off while typing: "/" jumps to search, "n" opens
  // the composer. Esc is the drawer's own (Radix closes on it).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) return;
      if (event.key === "/") { event.preventDefault(); searchRef.current?.focus(); }
      else if (event.key === "n" && canCreate && !composerOpen && !selectedId) { event.preventDefault(); setComposerOpen(true); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [canCreate, composerOpen, selectedId]);
  // How far the person has paged, read by refresh() without making it a
  // dependency: a new page must not re-trigger the mount fetch.
  const offsetRef = useRef(0);
  // The last board we handed to state, so a refresh can say what changed.
  const lastBoardRef = useRef(initialBoard);

  useEffect(() => {
    let previousVisit = 0;
    try { previousVisit = Number(window.localStorage.getItem(boardScope === "default" ? LAST_SEEN_KEY : `${LAST_SEEN_KEY}:${boardScope}`) ?? 0) || 0; } catch { /* Storage is optional. */ }
    const restore = window.setTimeout(() => setLastSeenAt(previousVisit), 0);
    const stamp = () => {
      try {
        window.localStorage.setItem(boardScope === "default" ? LAST_SEEN_KEY : `${LAST_SEEN_KEY}:${boardScope}`, String(Date.now()));
      } catch {
        // Best-effort; without it every finished card just reads as new.
      }
    };
    const onVisibility = () => { if (document.visibilityState === "hidden") stamp(); };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", stamp);
    return () => {
      window.clearTimeout(restore);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", stamp);
    };
  }, [boardScope]);

  const refresh = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    const generation = viewGeneration.current;
    try {
      // Re-read everything the person has scrolled into view, not just the
      // latest page: a refresh that fetched only page N would replace the
      // board with page N.
      const params = new URLSearchParams({ board: boardScope, offset: "0", limit: String(offsetRef.current + 200) });
      if (showArchived) params.set("includeArchived", "1");
      const response = await fetch(`/api/tasks?${params}`, {
        headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000),
      });
      if (generation !== viewGeneration.current) return;
      if (!response.ok) {
        const data = (await response.json().catch(() => ({}))) as { error?: string };
        setBoardError(data.error ?? "The board could not be refreshed.");
        return;
      }
      const data = (await response.json()) as { board?: KanbanBoard; runtimes?: TaskRuntime[] };
      if (generation !== viewGeneration.current) return;
      if (data.board && ((data.board.board ?? "default") !== boardScope || data.board.tasks.some((task) => (task.board ?? "default") !== boardScope))) throw new Error("Board source changed.");
      if (data.board) {
        data.board = { ...data.board, tasks: data.board.tasks.filter((task) => !confirmedDeletes.current.has(taskKey(task))) };
        if (data.board.available) {
          const changed = boardChangeAnnouncement(lastBoardRef.current.tasks, data.board.tasks);
          lastBoardRef.current = data.board;
          setBoard(data.board);
          if (changed) setAnnouncement(changed);
          setBoardError(null);
          setLastGoodAt(data.board.syncedAt);
        } else {
          // Worker down: keep the cards we have, say why they are stale.
          setBoardError(data.board.message ?? "The runtime worker did not answer.");
        }
      }
      if (data.runtimes) setRuntimes(data.runtimes);
    } catch {
      if (generation === viewGeneration.current) setBoardError("The board could not be refreshed. Retrying.");
    } finally {
      if (generation === viewGeneration.current) { inFlight.current = false; setLoadingArchive(false); }
    }
  }, [showArchived, boardScope]);

  const fetchAssignees = useCallback(async () => {
    try {
      const response = await fetch("/api/tasks/assignees", { headers: { accept: "application/json" } });
      if (!response.ok) return;
      const data = (await response.json()) as { assignees?: KanbanAssignee[] };
      if (data.assignees) setAssignees(data.assignees);
    } catch {
      // The picker falls back to free text when the roster is unavailable.
    }
  }, []);

  useEffect(() => {
    const first = setTimeout(() => void fetchAssignees(), 0);
    return () => clearTimeout(first);
  }, [fetchAssignees]);

  const loadMore = useCallback(async () => {
    if (inFlight.current || !board.hasMore) return;
    inFlight.current = true;
    setLoadingMore(true);
    setPageError(null);
    const generation = viewGeneration.current;
    try {
      const nextOffset = offset + 200;
      const params = new URLSearchParams({ board: boardScope, offset: String(nextOffset), limit: "200" });
      if (showArchived) params.set("includeArchived", "1");
      const response = await fetch(`/api/tasks?${params}`, { headers: { accept: "application/json" } });
      if (!response.ok) throw new Error("Could not load more tasks.");
      const data = (await response.json()) as { board?: KanbanBoard };
      const next = data.board;
      if (generation !== viewGeneration.current) return;
      if (next && ((next.board ?? "default") !== boardScope || next.tasks.some((task) => (task.board ?? "default") !== boardScope))) throw new Error("Board source changed.");
      if (!next?.available) throw new Error("Could not load more tasks.");
      const current = lastBoardRef.current;
      const merged: KanbanBoard = {
        ...next,
        tasks: [
          ...current.tasks,
          ...next.tasks.filter(
            (task) => !confirmedDeletes.current.has(taskKey(task)) && !current.tasks.some((known) => taskKey(known) === taskKey(task)),
          ),
        ],
      };
      lastBoardRef.current = merged;
      setBoard(merged);
      offsetRef.current = nextOffset;
      setOffset(nextOffset);
    } catch {
      if (generation === viewGeneration.current) setPageError("Could not load more tasks.");
    } finally {
      if (generation === viewGeneration.current) { inFlight.current = false; setLoadingMore(false); }
    }
  }, [board.hasMore, offset, showArchived, boardScope]);

  useEffect(() => {
    if (!board.hasMore) return;
    const node = loadMoreRef.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void loadMore();
      },
      { rootMargin: "600px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [board.hasMore, loadMore]);

  // The board is read live from the containers through the worker bridge —
  // no Supabase channel to subscribe to (2026-08-08 architecture decision).
  // One read on mount and one when the archived view toggles; `refresh` no
  // longer changes identity as the person pages, so paging never re-fires it.
  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Live changes arrive over /api/tasks/stream (the worker rings a doorbell,
  // the board re-reads). The poll stays as the fallback: fast while the
  // stream is down and a worker is busy, slow while the stream is live.
  const stream = useBoardStream(runtimes.length > 0, refresh, boardScope);
  const [freshnessNow, setFreshnessNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setFreshnessNow(Date.now()), 10_000);
    return () => clearInterval(timer);
  }, []);
  const freshness = boardFreshness(board.syncedAt, stream, freshnessNow);
  const boardBusy = board.tasks.some(
    (task) => task.status === "running" || task.status === "ready",
  );
  useAdaptivePoll(
    () => void refresh(),
    freshness === "live"
      ? { activeMs: 15_000, idleMs: 30_000, active: boardBusy }
      : { activeMs: 5000, idleMs: 30_000, active: boardBusy },
  );

  const nudge = useCallback(() => {
    const a = setTimeout(refresh, 1200);
    const b = setTimeout(refresh, 3500);
    return () => { clearTimeout(a); clearTimeout(b); };
  }, [refresh]);

  // Successes fade on their own; a failure stays until it is dismissed.
  useEffect(() => {
    if (!toast || toast.tone === "error") return;
    const timer = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(timer);
  }, [toast]);

  const notify = useCallback((text: string, tone: Toast["tone"] = "success") => {
    setToast({ text, tone });
  }, []);

  const tasks = board.tasks;
  const pendingActions = useMemo(() => new Map([...pending].map(([key, value]) => [key, value.action])), [pending]);
  const isMoving = (task: KanbanTask) => moving.has(taskKey(task)) || pending.has(taskKey(task));

  useEffect(() => {
    if (!pending.size) return;
    let disposed = false;
    let reading = false;
    const controller = new AbortController();
    const check = async () => {
      if (reading) return;
      reading = true;
      try {
        const ids = [...pending.values()].map((entry) => entry.opId);
        const { operations, error: readError } = await readTaskOperationStatuses(ids, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
        });
        if (disposed) return;
        const missing = [...pending.values()].some((entry) => !operations.some((op) => op.id === entry.opId));
        const slow = [...pending.values()].some((entry) => Date.now() - entry.at > 60_000);
        setOperationError(readError ?? (missing ? "Some task actions could not be found. Their completion has not been confirmed."
          : slow ? "Your task action is still pending. The runtime may be busy; this page keeps checking." : null));
        const settled: string[] = [];
        const deleted = new Set<string>();
        for (const [key, entry] of pending) {
          const op = operations.find((operation) => operation.id === entry.opId);
          if (!op || (op.status !== "done" && op.status !== "failed")) continue;
          settled.push(key);
          if (op.status === "failed") {
            const message = op.error || "The action failed. Try again.";
            setActionErrors((current) => new Map(current).set(key, message));
            notify(`${entry.title}: ${message}`, "error");
          }
          else {
            if (entry.action === "delete") { deleted.add(key); confirmedDeletes.current.add(key); }
            notify(entry.action === "delete" ? `Deleted “${entry.title}”.` : `Updated “${entry.title}”.`);
          }
        }
        if (settled.length) {
          setPending((current) => { const next = new Map(current); for (const key of settled) next.delete(key); return next; });
          if (deleted.size) {
            setBoard((current) => ({ ...current, tasks: current.tasks.filter((task) => !deleted.has(taskKey(task))) }));
            setSelectedId((current) => current && deleted.has(current) ? null : current);
          }
          void refresh();
        }
      } catch {
        if (!disposed) setOperationError("Could not check task actions. Your tasks remain visible while we retry.");
      } finally { reading = false; }
    };
    void check();
    const timer = setInterval(() => void check(), 3000);
    return () => { disposed = true; controller.abort(); clearInterval(timer); };
  }, [pending, notify, refresh]);

  const assigneeIndex = useMemo(() => {
    const names = new Set<string>();
    let unassigned = false;
    for (const task of tasks) {
      if (task.status === "archived") continue;
      if (task.assignee) names.add(task.assignee);
      else unassigned = true;
    }
    return { names: [...names].sort(), unassigned };
  }, [tasks]);

  useEffect(() => {
    if (lockedAssignee) return;
    if (assigneeFilter === null) return;
    const stillHasBucket =
      assigneeFilter === "" ? assigneeIndex.unassigned : assigneeIndex.names.includes(assigneeFilter);
    if (!stillHasBucket) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setAssigneeFilter(null);
    }
  }, [assigneeFilter, assigneeIndex, lockedAssignee]);

  // The Tasks-only picker is hidden in Routines. Preserve its selection for
  // returning to Tasks, while keeping an embedded agent's locked scope intact.
  const effectiveAssigneeFilter = view === "routines" ? lockedAssignee : assigneeFilter;
  const filteredTasks = useMemo(() => {
    let list = tasks;
    if (runtimeFilter !== null) list = list.filter((task) => task.runtimeId === runtimeFilter);
    if (effectiveAssigneeFilter === "") list = list.filter((task) => !task.assignee);
    else if (effectiveAssigneeFilter !== null) list = list.filter((task) => task.assignee === effectiveAssigneeFilter);
    const query = search.trim().toLowerCase();
    if (query) {
      list = list.filter((task) =>
        task.title.toLowerCase().includes(query)
        || task.id.toLowerCase().includes(query)
        || (task.assignee ?? "").toLowerCase().includes(query)
        || (task.result ?? "").toLowerCase().includes(query)
        || (task.blockReason ?? "").toLowerCase().includes(query)
        || task.attachments.some((attachment) => attachment.name.toLowerCase().includes(query)));
    }
    return list;
  }, [tasks, runtimeFilter, effectiveAssigneeFilter, search]);

  const sections = useMemo(() => {
    const grouped = sectionize(filteredTasks);
    if (view === "finished") return { ...grouped, justFinished: filteredTasks.filter((task) => task.status === "done" && !task.swarmPlanning).sort((left, right) => Date.parse(right.completedAt ?? right.createdAt ?? "") - Date.parse(left.completedAt ?? left.createdAt ?? "")) };
    if (view !== "active") return grouped;
    const remaining = filteredTasks.filter((task) => !needsPerson(task));
    return { ...grouped, running: remaining.filter((task) => task.status === "running"), ready: remaining.filter((task) => task.status === "ready" || task.status === "scheduled"), todo: remaining.filter((task) => task.status === "todo" || (task.status === "triage" && !isTaskWaiting(task))), waiting: remaining.filter(isTaskWaiting) };
  }, [filteredTasks, view]);
  // Search selects entire repeated workflows, never just a subset of their
  // executions. Otherwise searching one result could hide the other 18 runs.
  const routineSeries = useMemo(() => sectionize(tasks.filter((task) =>
    (runtimeFilter === null || task.runtimeId === runtimeFilter)
    && (effectiveAssigneeFilter === null || (effectiveAssigneeFilter === "" ? !task.assignee : task.assignee === effectiveAssigneeFilter)),
  )).routines, [tasks, runtimeFilter, effectiveAssigneeFilter]);
  const activeCount = filteredTasks.filter((task) => !["done", "archived"].includes(task.status)).length;
  const completedCount = filteredTasks.filter((task) => task.status === "done" && !task.swarmPlanning).length;
  const archivedTasks = useMemo(
    () => filteredTasks.filter((task) => task.status === "archived")
      .sort((left, right) => Date.parse(right.completedAt ?? right.createdAt ?? "0") - Date.parse(left.completedAt ?? left.createdAt ?? "0")),
    [filteredTasks],
  );
  const freshCount = useMemo(
    () => sections.justFinished.filter((task) => Date.parse(task.completedAt ?? "") > lastSeenAt).length,
    [sections.justFinished, lastSeenAt],
  );

  // Dependency edges arrive as task ids on each card (live board only); this
  // map turns them into readable "Waiting on: …" labels without extra fetches.
  const titlesById = useMemo(() => {
    const map = new Map<string, string>();
    for (const task of tasks) map.set(taskKey(task), task.title);
    return map;
  }, [tasks]);

  const selectedTask = selectedId
    ? tasks.find((task) => taskKey(task) === selectedId) ?? null
    : null;
  // For a routine run, the drawer also lists the job's other runs.
  const selectedSiblings = useMemo(() => {
    if (!selectedTask) return [];
    const series = sections.routines.find((entry) => entry.runs.some((run) => taskKey(run) === taskKey(selectedTask)));
    return series ? series.runs.filter((run) => taskKey(run) !== taskKey(selectedTask)) : [];
  }, [sections.routines, selectedTask]);

  const afterAction = useCallback((message: string) => {
    notify(message);
    void fetchAssignees();
    nudge();
  }, [fetchAssignees, notify, nudge]);

  const runTaskOp = useCallback(async (
    task: KanbanTask,
    action: TaskAction,
    opts: TaskOpOptions = {},
  ): Promise<string | null> => {
    const key = taskKey(task);
    if (submittingOps.current.has(key) || pending.has(key)) return "A task action is already pending.";
    submittingOps.current.add(key);
    setActionErrors((current) => { const next = new Map(current); next.delete(key); return next; });
    setMoving((current) => new Set(current).add(key));
    try {
      const response = await fetch(`/api/tasks/${encodeURIComponent(task.id)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action,
          runtimeId: task.runtimeId,
          ...(task.board && task.board !== "default" ? { board: task.board } : {}),
          text: opts.text,
          assignee: opts.assignee,
          kind: opts.kind,
        }),
      });
      if (!response.ok) {
        const data = (await response.json().catch(() => ({}))) as { error?: string };
        return data.error ?? "That action could not be queued.";
      }
      const data = await response.json() as { opId?: string };
      if (!data.opId) return "The runtime did not confirm this action. Refresh before trying again.";
      setPending((current) => new Map(current).set(key, { opId: data.opId!, action, title: task.title, at: Date.now() }));
      return null;
    } catch {
      return "That action could not be queued.";
    } finally {
      submittingOps.current.delete(key);
      setMoving((current) => {
        const next = new Set(current);
        next.delete(taskKey(task));
        return next;
      });
    }
  }, [pending]);

  // Inline actions from the Needs-you rows: one op, then a toast either way.
  const quickAct = useCallback(async (task: KanbanTask, action: TaskAction) => {
    const failure = await runTaskOp(task, action);
    if (failure) {
      notify(failure, "error");
      return;
    }
    afterAction(
      "Action queued. Waiting for the runtime to confirm.",
    );
  }, [afterAction, notify, runTaskOp]);

  // One batch op per runtime: the batch route authorizes against a single
  // runtime, and a finished list can mix the personal and company boards.
  const archiveAllDone = useCallback(async () => {
    const done = sections.justFinished;
    if (done.length === 0 || archivingDone) return;
    setConfirmingArchiveAll(false);
    setArchivingDone(true);
    try {
      const byRuntime = new Map<string, string[]>();
      for (const task of done) byRuntime.set(task.runtimeId, [...(byRuntime.get(task.runtimeId) ?? []), task.id]);
      let queued = 0;
      let failed = 0;
      for (const [runtimeId, ids] of byRuntime) {
        for (let index = 0; index < ids.length; index += 50) {
          const response = await fetch("/api/tasks/batch", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ runtimeId, ...(boardScope === "default" ? {} : { board: boardScope }), action: "archive", taskIds: ids.slice(index, index + 50) }),
          });
          const data = (await response.json().catch(() => ({}))) as { queued?: string[]; failed?: unknown[] };
          queued += data.queued?.length ?? 0;
          failed += data.failed?.length ?? (response.ok ? 0 : Math.min(50, ids.length - index));
        }
      }
      if (failed) notify(`Archiving ${queued}; ${failed} could not be queued.`, "error");
      else notify(`Archiving ${queued} finished card${queued === 1 ? "" : "s"}.`);
      nudge();
    } catch {
      notify("Archiving could not be queued.", "error");
    } finally {
      setArchivingDone(false);
    }
  }, [archivingDone, notify, nudge, sections.justFinished, boardScope]);

  const open = useCallback((task: KanbanTask) => setSelectedId(taskKey(task)), []);

  // Keep the URL honest about the two states worth sharing: the archived
  // view and the open card. replaceState, so the back button is not spammed.
  useEffect(() => {
    const url = new URL(window.location.href);
    if (showArchived) url.searchParams.set("includeArchived", "1");
    else url.searchParams.delete("includeArchived");
    const openTask = selectedTask?.id ?? null;
    if (openTask) {
      url.searchParams.set("task", openTask);
      url.searchParams.set("runtime", selectedTask!.runtimeId);
    } else {
      url.searchParams.delete("task");
      url.searchParams.delete("runtime");
    }
    window.history.replaceState(null, "", url);
  }, [showArchived, selectedTask?.id, selectedTask?.runtimeId]);
  // The default runtime scope (My Saad) is not a filter the person applied;
  // only a workspace they chose, an agent chip, or a search counts.
  const filtered = search.trim().length > 0
    || (assigneeFilter !== null && assigneeFilter !== lockedAssignee)
    || (runtimes.length > 1 && runtimeFilter !== null
      && runtimeFilter !== runtimes.find((runtime) => runtime.workspaceMode === "personal")?.runtimeId);
  const nothingAtAll = !showArchived
    && sections.needsYou.length + sections.justFinished.length + sections.running.length
      + sections.plans.length + sections.review.length + sections.unknown.length + sections.ready.length + sections.todo.length + sections.waiting.length + sections.routines.length === 0;

  const header = heading === false ? null : heading ?? (view === "routines" ? { title: "Routines", description: "Manage schedules and read the results of every run." } : DEFAULT_HEADING);
  const newTaskButton = (
    <div style={{display:"flex",gap:".5rem",flexWrap:"wrap"}}>
    {!lockedAssignee ? <button className="secondary-button" type="button" disabled={!canCreate} onClick={() => setSwarmOpen(true)}>Collaborative task</button> : null}
    <button
      className="primary-button task-new-button"
      type="button"
      disabled={!canCreate}
      onClick={() => setComposerOpen(true)}
      title={canCreate ? undefined : "Connect a Saad runtime to create tasks"}
    >
      <Plus size={16} /> New task
    </button>
    </div>
  );
  // Never connected (no runtime at all) reads differently from a runtime that
  // is not answering right now; the second one gets a Retry.
  const neverConnected = runtimes.length === 0;

  return (
    <div className={embedded ? "task-center workspace-page" : "page task-center workspace-page"}>
      {header ? (
        <WorkspacePageHeader
          className="page-header"
          eyebrow={header.eyebrow ?? (view === "routines" ? "Automation" : "Agent work")}
          title={header.title}
          description={header.description}
          actions={view !== "routines" ? newTaskButton : undefined}
          compact={embedded}
        />
      ) : null}

      {swarmRequests.map(request => <SwarmQueueStatus key={request.opId} {...request} board={boardScope} onCreated={refresh} />)}

      {/* Proposals sit above the board: they are the only thing here that is
          waiting on a person rather than on an agent. Renders nothing when the
          queue is empty. */}
      {!lockedAssignee && boardScope === "default" ? <TaskSuggestions onAccepted={() => void refresh()} /> : null}

      {kanbanHealth === "permission_repair_required" ? (
        <Note tone="attention" className="task-board-health" role="alert" icon={<CircleAlert aria-hidden="true" />}>
          <strong>Your task board is temporarily read-only while we repair it.</strong>
          <span>
            Nothing is lost. You can still read every card; creating and changing tasks
            comes back on its own once the repair finishes.
          </span>
          <details className="task-board-health-detail">
            <summary>Technical detail</summary>
            <span>
              Runtime data ownership mismatch (kanbanHealth: permission_repair_required).
              Automatic repair runs on the next runtime restart.
            </span>
          </details>
        </Note>
      ) : null}

      {boardError && tasks.length > 0 ? (
        <Note className="task-board-health" data-stale="true" role="status" icon={<CircleAlert aria-hidden="true" />}>
          <strong>Showing the last board we could read</strong>
          <span>
            {boardError}
            {lastGoodAt ? ` Last good read ${relative(lastGoodAt)}.` : ""}
            {" "}Retrying automatically.
          </span>
          <button className="soft-button task-board-health-retry" onClick={() => void refresh()} type="button">
            <RotateCcw size={13} /> Retry now
          </button>
        </Note>
      ) : null}

      {pending.size > 0 ? <p className="task-operation-status" role="status"><LoaderCircle className="spin" size={14} /> {pending.size} task action{pending.size === 1 ? "" : "s"} pending confirmation. You can keep browsing.</p> : null}
      {operationError ? <p className="task-form-error" role="status">{operationError}</p> : null}
      <div className="task-controls">
      {!showArchived ? (
        <nav className="task-view-tabs" aria-label="Task view">
          {/* One segmented strip: the three board views, then Routines set a
              step apart as the automation view. Buttons keep aria-pressed (not
              a tablist) because each one rewrites the URL. */}
          <div className="ui-segmented task-view-group" role="group" aria-label="Task views">
            {([
              ["all", "All tasks", filteredTasks.filter((task) => task.status !== "archived").length],
              ["active", "Active", activeCount],
              ["finished", "Completed", completedCount],
            ] as const).map(([value, label, count]) => <button className="task-view-tab" type="button" aria-pressed={view === value} key={value} onClick={() => setView(value)}>{label}<small data-tab-count="">{count}</small></button>)}
            <button className="task-view-tab task-view-tab-routines" type="button" aria-pressed={view === "routines"} onClick={() => setView("routines")}><Repeat2 size={15} aria-hidden="true" />Routines</button>
          </div>
        </nav>
      ) : null}
      <div className="task-board-tools ui-toolbar">
        <label className="task-search ui-search">
          <Search aria-hidden="true" />
          <input
            aria-label="Search tasks"
            autoComplete="off"
            name="task-search"
            placeholder={view === "routines" ? "Search routines and results…" : "Search tasks…"}
            ref={searchRef}
            spellCheck={false}
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <div className="task-board-tools-right">
          {!embedded && !lockedAssignee && view !== "routines" ? <SelectField label="Board" aria-label="Choose board" value={boardScope} onChange={(event) => chooseBoard(event.target.value)} disabled={Boolean(boardsError)}>
            {!boardChoices.some((choice) => choice.slug === boardScope) ? <option value={boardScope}>{boardScope} (unavailable)</option> : null}
            {boardChoices.map((choice) => <option key={choice.slug} value={choice.slug}>{choice.name}</option>)}
          </SelectField> : null}
          {boardsError && view !== "routines" ? <span role="status" className="small muted">{boardsError}</span> : null}
          {runtimes.length > 1 ? (
            <SelectField className="task-filter-select" label="Workspace" aria-label="Filter by workspace" value={runtimeFilter ?? ""} onChange={(event) => setRuntimeFilter(event.target.value || null)}>
              <option value="">All workspaces</option>
              {runtimes.map((runtime) => <option key={runtime.runtimeId} value={runtime.runtimeId}>{runtime.displayName}</option>)}
            </SelectField>
          ) : null}
          {view !== "routines" && !lockedAssignee && assigneeIndex.names.length + (assigneeIndex.unassigned ? 1 : 0) > 1 ? (
            <SelectField className="task-filter-select" label="Agent" aria-label="Filter tasks by agent" value={assigneeFilter === null ? "all" : `agent:${assigneeFilter}`} onChange={(event) => setAssigneeFilter(event.target.value === "all" ? null : event.target.value.slice(6))}>
              <option value="all">All agents</option>
              {assigneeIndex.names.map((name) => <option key={name} value={`agent:${name}`}>{agentLabel(name)}</option>)}
              {assigneeIndex.unassigned ? <option value="agent:">Unassigned</option> : null}
            </SelectField>
          ) : null}
          {view !== "routines" || showArchived ? <button
            className="task-archive-toggle"
            aria-label={showArchived ? "Back to the board" : `Archived${board.archivedCount ? ` · ${board.archivedCount}` : ""}`}
            aria-pressed={showArchived}
            data-active={showArchived || undefined}
            onClick={() => { viewGeneration.current += 1; inFlight.current = false; setLoadingMore(false); setPageError(null); setLoadingArchive(true); setShowArchived((current) => !current); offsetRef.current = 0; setOffset(0); }}
            type="button"
            title="Archived cards are hidden by default"
          >
            <Archive size={13} aria-hidden="true" />
            <span className="task-archive-label">{showArchived ? "Back to the board" : "Archived"}</span>
            {!showArchived && board.archivedCount ? <small className="task-archive-count">{board.archivedCount}</small> : null}
          </button> : null}
          {header || view === "routines" ? null : newTaskButton}
        </div>
      </div>
      </div>

      {view === "routines" && !showArchived ? <RoutinesWorkspace initialSeriesKey={routineSelection} series={routineSeries} runtimeFilter={runtimeFilter} search={search} onOpen={open} /> : (!board.available || boardError) && !tasks.length ? (
        neverConnected ? (
          <EmptyState
            className="task-empty"
            icon={<Clock />}
            title="No runtime connected yet."
            description="Your task board will appear here once a Saad runtime is connected."
          />
        ) : (
          <EmptyState
            className="task-empty"
            role="status"
            icon={<CircleAlert />}
            title="Couldn't reach your runtime."
            description={<>{boardError ?? board.message ?? "It may be restarting."} Your tasks are still there; this page keeps retrying on its own.</>}
            actions={(
              <button className="secondary-button" onClick={() => void refresh()} type="button">
                <RotateCcw size={14} /> Retry
              </button>
            )}
          />
        )
      ) : showArchived ? (
        <TaskSection id="archived" label="Archived" hint="Kept for the record" count={archivedTasks.length} empty={loadingArchive ? "Loading archived tasks…" : "Nothing archived yet."}>
          <TileList className="inbox-cards" gap="lg">
            {archivedTasks.map((task, index) => (
              <InboxCard index={index} key={taskKey(task)} moving={isMoving(task)} task={task} titles={titlesById} onOpen={() => open(task)} />
            ))}
          </TileList>
        </TaskSection>
      ) : (view === "active" && activeCount === 0) || (view === "finished" && completedCount === 0) ? (
        <section className="task-view-empty ui-empty">
          <span className="ui-empty-icon">{view === "active" ? <Clock /> : <CircleCheck />}</span>
          <h2 className="ui-empty-title">{view === "active" ? "Nothing in progress" : "No completed tasks yet"}</h2>
          <p className="ui-empty-description">{view === "active" ? "When an agent starts new work, follow it here." : "Finished results will appear here, ready to read."}</p>
          <div className="ui-empty-actions"><button className="soft-button" type="button" onClick={() => setView("all")}>View all tasks</button></div>
        </section>
      ) : nothingAtAll && !boardError ? (
        <EmptyState
          className="task-empty"
          icon={filtered ? <Search /> : <Plus />}
          title={filtered ? "Nothing matches." : "No tasks yet."}
          description={filtered
            ? "Clear the search or the filters to see the whole board."
            : canCreate
              ? "Create one and your agent picks it up on its own; you will see it move through here."
              : "Connect a Saad runtime to start dispatching work."}
          actions={filtered ? <button type="button" className="secondary-button" onClick={() => { setSearch(""); setAssigneeFilter(lockedAssignee); setRuntimeFilter(null); setView("all"); }}>Clear filters</button> : undefined}
        />
      ) : (
        <div className="task-inbox" data-view={view}>
          {sections.needsYou.length > 0 ? (
            <TaskSection id="needs-you" label="Your input" hint="An agent has a specific question" count={sections.needsYou.length} tone="attention">
              <div className="needs-rows ui-stack" data-gap="sm">
                {sections.needsYou.map((task, index) => (
                  <NeedsYouRow
                    index={index}
                    key={taskKey(task)}
                    moving={isMoving(task)}
                    task={task}
                    onOpen={() => open(task)}
                    onAct={(action) => void quickAct(task, action)}
                  />
                ))}
              </div>
            </TaskSection>
          ) : null}


          <TaskSection id="running" label="In progress" hint="A worker is on it" count={sections.running.length} tone="info" empty="No worker is busy right now.">
            <TileList className="inbox-cards" gap="lg">
              {sections.running.map((task, index) => (
                <InboxCard index={index} key={taskKey(task)} moving={isMoving(task)} task={task} titles={titlesById} onOpen={() => open(task)} />
              ))}
            </TileList>
          </TaskSection>

          {sections.plans.length > 0 ? <TaskSection id="collaborations" label="Collaboration plans" hint="Open a plan to see worker, review, and final writing progress" count={sections.plans.length}>
            <TileList className="inbox-cards" gap="lg">{sections.plans.map((task,index)=><InboxCard index={index} key={taskKey(task)} moving={isMoving(task)} task={task} titles={titlesById} onOpen={()=>open(task)}/>)}</TileList>
          </TaskSection> : null}

          {sections.review.length > 0 ? (
            <TaskSection id="review" label="In review" hint="Awaiting the assigned reviewer" count={sections.review.length}>
              <TileList className="inbox-cards" gap="lg">{sections.review.map((task, index) => <InboxCard index={index} key={taskKey(task)} moving={isMoving(task)} task={task} titles={titlesById} onOpen={() => open(task)} />)}</TileList>
            </TaskSection>
          ) : null}
          {sections.unknown.length > 0 ? (
            <TaskSection id="unknown" label="Unrecognized state" hint="Open the task to inspect its native state" count={sections.unknown.length}>
              <TileList className="inbox-cards" gap="lg">{sections.unknown.map((task, index) => <InboxCard index={index} key={taskKey(task)} moving={isMoving(task)} task={task} titles={titlesById} onOpen={() => open(task)} />)}</TileList>
            </TaskSection>
          ) : null}

          {sections.waiting.length > 0 ? (
            <TaskSection id="waiting" label="Waiting" hint="Dependencies or a runtime issue" count={sections.waiting.length}>
              <TileList className="inbox-cards" gap="lg">{sections.waiting.map((task, index) => <InboxCard index={index} key={taskKey(task)} moving={isMoving(task)} task={task} titles={titlesById} onOpen={() => open(task)} />)}</TileList>
            </TaskSection>
          ) : null}

          <TaskSection id="queued" label="Queued" hint="Ready and todo, waiting for a worker" count={sections.ready.length + sections.todo.length} defaultOpen={sections.ready.length + sections.todo.length > 0} empty="The queue is empty.">
            <TileList className="inbox-cards" gap="lg">
              {[...sections.ready, ...sections.todo].map((task, index) => (
                <InboxCard index={index} key={taskKey(task)} moving={isMoving(task)} task={task} titles={titlesById} onOpen={() => open(task)} />
              ))}
            </TileList>
          </TaskSection>

          <TaskSection
            id="finished"
            label="Just finished"
            hint={freshCount ? `${freshCount} new since your last visit` : "Results ready to read"}
            count={sections.justFinished.length}
            tone="positive"
            empty="Nothing finished yet. Results land here with their attachments."
            action={sections.justFinished.length > 0 ? (
              confirmingArchiveAll && !archivingDone ? (
                <span className="task-inline-confirm" role="group" aria-label="Confirm archiving every finished card">
                  <span>Archive {sections.justFinished.length} finished?</span>
                  <button autoFocus className="primary-button" onClick={() => void archiveAllDone()} type="button">
                    Yes, archive
                  </button>
                  <button className="ghost-button" onClick={() => setConfirmingArchiveAll(false)} type="button">
                    Keep
                  </button>
                </span>
              ) : (
                <button
                  className="soft-button"
                  disabled={archivingDone}
                  onClick={() => setConfirmingArchiveAll(true)}
                  type="button"
                  title="Archive every finished card — they stay readable under Archived"
                >
                  {archivingDone ? <LoaderCircle className="spin" size={13} /> : <Archive size={13} />} Archive all
                </button>
              )
            ) : null}
          >
            <TileList className="inbox-cards" gap="lg">
              {sections.justFinished.map((task, index) => (
                <InboxCard
                  fresh={Date.parse(task.completedAt ?? "") > lastSeenAt}
                  index={index}
                  key={taskKey(task)}
                  moving={isMoving(task)}
                  task={task}
                  titles={titlesById}
                  onOpen={() => open(task)}
                />
              ))}
            </TileList>
          </TaskSection>


          <TaskSection
            id="routines"
            label="Repeated activity"
            hint={sections.routineRunCount ? `${sections.routineRunCount} executions, grouped by workflow` : "Past runs grouped together"}
            count={sections.routines.length}
            empty="Repeated activity appears after similar tasks run again."
            action={<button className="ghost-button" type="button" onClick={() => setView("routines")}>Browse history <Repeat2 size={13} /></button>}
          >
            <TileList className="routine-rows" gap="lg">
              {sections.routines.map((series, index) => (
                <RoutineRow index={index} key={series.key} series={series} onOpen={() => { setRoutineSelection(series.key); setView("routines"); }} />
              ))}
            </TileList>
          </TaskSection>
        </div>
      )}

      {board.hasMore ? (
        <div className="task-load-more" ref={loadMoreRef}>
          {loadingMore ? <LoaderCircle aria-hidden="true" className="spin" size={14} /> : null}
          <span>
            {pageError ?? (loadingMore ? "Loading more" : "More tasks available")}
            {!showArchived && board.totalCount
              ? ` · ${Math.max(0, board.totalCount - board.tasks.length)} remaining`
              : ""}
          </span>
          <button className="soft-button" type="button" disabled={loadingMore} onClick={() => void loadMore()}>{pageError ? "Retry loading" : "Load more"}</button>
        </div>
      ) : null}

      {board.syncedAt || lastGoodAt ? (
        <p className="task-synced">
          <Clock size={12} aria-hidden="true" />
          {/* A locked board only shows one agent's cards, so count those. */}
          {`${lockedAssignee ? filteredTasks.filter((task) => task.status !== "archived").length : board.totalCount ?? board.tasks.length} tasks`}
          {!lockedAssignee && board.archivedCount ? ` · ${board.archivedCount} archived` : ""}
          {" · "}board synced {relative(board.syncedAt ?? lastGoodAt)}
          <span className="task-live" role="status" title={freshness === "live" ? "Connected with a recent board snapshot" : "The connection and the latest task snapshot may differ"}>
            <StatusDot tone={freshness === "live" ? "positive" : "attention"} live={freshness === "live"} className="task-live-dot" />
            {freshness === "delayed" ? "Updates delayed" : freshness === "disconnected" ? "Reconnecting" : freshness}
          </span>
          {freshness !== "live" ? <button type="button" className="soft-button" onClick={() => void refresh()}>Refresh tasks</button> : null}
        </p>
      ) : null}

      {swarmOpen ? <SwarmDialog board={boardScope} runtimeIds={boardRuntimes.map(runtime => runtime.runtimeId)} onClose={() => setSwarmOpen(false)} onQueued={(opId,runtimeId) => setSwarmRequests(current => [...current,{opId,runtimeId}])} /> : null}
      {composerOpen ? (
        <NewTaskDialog
          boardScope={boardScope}
          lockedAssignee={lockedAssignee}
          onClose={() => setComposerOpen(false)}
          runtimes={boardRuntimes}
          assignees={assignees}
          boardTasks={tasks}
          onCreated={() => {
            void fetchAssignees();
            afterAction("Task queued — Saad will pick it up in a moment.");
          }}
        />
      ) : null}

      {selectedTask ? (
        <TaskDrawer
          key={selectedId ?? ""}
          task={selectedTask}
          boardTasks={tasks}
          titles={titlesById}
          assignees={assignees}
          runtimeLabel={runtimes.find((runtime) => runtime.runtimeId === selectedTask.runtimeId)?.displayName ?? null}
          onClose={() => setSelectedId(null)}
          onActed={afterAction}
          onRunOp={runTaskOp}
          pendingAction={pendingActions.get(taskKey(selectedTask)) ?? null}
          actionError={actionErrors.get(taskKey(selectedTask)) ?? null}
          siblings={selectedSiblings}
          onOpenSibling={open}
        />
      ) : null}

      {/* What the last poll changed, for screen readers; visually silent. */}
      <div aria-live="polite" className="sr-only" role="status">{announcement}</div>

      {toast ? (
        toast.tone === "error" ? (
          <div className="task-toast" data-tone="error" role="alert">
            <CircleAlert aria-hidden="true" size={15} /> {toast.text}
            <button
              aria-label="Dismiss"
              className="icon-button task-toast-close"
              onClick={() => setToast(null)}
              type="button"
            >
              <X size={14} />
            </button>
          </div>
        ) : (
          <div className="task-toast" data-tone="success" role="status">
            <CircleCheck aria-hidden="true" size={15} /> {toast.text}
          </div>
        )
      ) : null}
    </div>
  );
}

function NewTaskDialog({
  onClose, runtimes, assignees, boardTasks, onCreated, lockedAssignee = null, boardScope = "default",
}: {
  boardScope?: string;
  onClose: () => void;
  runtimes: TaskRuntime[];
  assignees: KanbanAssignee[];
  boardTasks: KanbanTask[];
  onCreated: () => void;
  /** Per-agent page: new tasks always go to this agent. */
  lockedAssignee?: string | null;
}) {
  // One chatbox, one task: the first line becomes the title, the rest the
  // detail. Everything else (agent, workspace, priority) is automatic unless
  // the person opens Advanced.
  const [description, setDescription] = useState("");
  const [advanced, setAdvanced] = useState(false);
  const [runtimeId, setRuntimeId] = useState(
    () => runtimes.find((runtime) => runtime.isDefault)?.runtimeId
      ?? runtimes.find((runtime) => runtime.workspaceMode === "personal")?.runtimeId
      ?? runtimes[0]?.runtimeId
      ?? "",
  );
  const [assignee, setAssignee] = useState("");
  const [workspace, setWorkspace] = useState("scratch");
  const [workspacePath, setWorkspacePath] = useState("");
  const [skills, setSkills] = useState("");
  const [parentId, setParentId] = useState("");
  const [highPriority, setHighPriority] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const runtimeAssignees = assignees.filter((entry) => entry.runtimeId === runtimeId);
  // Per-agent in-flight load from the live board, so the default picker can
  // hand a new card to the least busy agent (each profile runs one card at a
  // time — spreading cards across agents is how tasks truly run in parallel).
  const busyCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const task of boardTasks) {
      if ((task.status === "running" || task.status === "ready") && task.assignee) {
        counts.set(task.assignee, (counts.get(task.assignee) ?? 0) + 1);
      }
    }
    return counts;
  }, [boardTasks]);
  const defaultAssignee = useMemo(() => {
    const options = runtimeAssignees.filter((entry) => entry.name !== "none");
    if (options.length === 0) return "";
    return [...options].sort(
      (left, right) => (busyCounts.get(left.name) ?? 0) - (busyCounts.get(right.name) ?? 0),
    )[0].name;
  }, [runtimeAssignees, busyCounts]);
  const changeRuntime = (value: string) => {
    setRuntimeId(value);
    const list = assignees.filter((entry) => entry.runtimeId === value && entry.name !== "none");
    const leastBusy = [...list].sort(
      (left, right) => (busyCounts.get(left.name) ?? 0) - (busyCounts.get(right.name) ?? 0),
    )[0]?.name ?? "";
    setAssignee(leastBusy);
  };
  const parentOptions = boardTasks.filter((task) => task.runtimeId === runtimeId && task.status !== "archived");
  const effectiveAssignee = lockedAssignee ?? (assignee || defaultAssignee || "");

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const text = description.trim();
    if (!text || submitting) return;
    setSubmitting(true);
    setError(null);
    const lines = text.split("\n");
    const title = (lines[0]?.trim() || text).slice(0, 500);
    const body = lines.slice(1).join("\n").trim().slice(0, 20000);
    const workspaceValue =
      workspace === "scratch" ? "scratch"
        : workspace === "worktree" ? (workspacePath.trim() ? `worktree:${workspacePath.trim()}` : "worktree")
          : `dir:${workspacePath.trim()}`;
    try {
      const response = await fetch("/api/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          runtimeId,
          ...(boardScope === "default" ? {} : { board: boardScope }),
          title,
          body: body || undefined,
          assignee: effectiveAssignee || undefined,
          priority: highPriority ? 5 : 0,
          parentTaskId: parentId || undefined,
          workspace: workspaceValue,
          skills: skills.trim() || undefined,
          status: "todo",
        }),
      });
      if (!response.ok) {
        const data = (await response.json().catch(() => ({}))) as { error?: string };
        setError(data.error ?? "The task could not be queued.");
        return;
      }
      onClose();
      onCreated();
    } catch {
      setError("The task could not be queued.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog.Root defaultOpen onOpenChange={(next) => { if (!next) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog-content task-new">
          <div className="task-new-head">
            <div>
              <Dialog.Title className="dialog-title">New task</Dialog.Title>
              <Dialog.Description className="dialog-description">
                Just say what you need. Saad assigns it and works it in the background.
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <button aria-label="Close" className="icon-button" type="button"><X size={17} /></button>
            </Dialog.Close>
          </div>
          <form className="task-new-form" onSubmit={submit}>
            <FieldStack label="Task" htmlFor="task-new-description" className="task-field">
              <TextAreaField
                id="task-new-description"
                autoFocus
                className="task-chatbox"
                placeholder={"e.g. Research the AI coding agent market and write a one-page report with citations.\nThe first line becomes the title, the rest becomes the description."}
                value={description}
                maxLength={20000}
                rows={5}
                onChange={(event) => setDescription(event.target.value)}
              />
            </FieldStack>
            <FieldStack
              label="Assign to"
              htmlFor="task-new-assignee"
              className="task-field"
              help={lockedAssignee
                ? "New tasks are assigned to this agent."
                : "Auto-picks the least busy agent — cards spread across agents to run in parallel."}
            >
              {lockedAssignee ? (
                <TextField id="task-new-assignee" readOnly value={agentLabel(lockedAssignee)} />
              ) : (
                <SelectField
                  id="task-new-assignee"
                  value={effectiveAssignee}
                  onChange={(event) => setAssignee(event.target.value)}
                >
                  {runtimeAssignees.length === 0 ? <option value="">No agents yet</option> : null}
                  {runtimeAssignees.filter((entry) => entry.name !== "none").map((entry) => {
                    const busy = busyCounts.get(entry.name) ?? 0;
                    return (
                      <option key={entry.name} value={entry.name}>
                        {agentLabel(entry.name)}{busy > 0 ? ` · ${busy} in flight` : ""}
                      </option>
                    );
                  })}
                </SelectField>
              )}
            </FieldStack>
            <details className="task-advanced" open={advanced} onToggle={(event) => setAdvanced(event.currentTarget.open)}>
              <summary>Advanced options</summary>
              {/* Workspace and working directory share one row; the optional
                  path takes a full row of its own when it applies. */}
              <div className="task-new-grid">
                <FieldStack label="Workspace" htmlFor="task-new-runtime" className="task-field">
                  <SelectField id="task-new-runtime" value={runtimeId} onChange={(event) => changeRuntime(event.target.value)}>
                    {runtimes.map((runtime) => (
                      <option key={runtime.runtimeId} value={runtime.runtimeId}>
                        {runtime.displayName}{runtime.isDefault ? " · default" : ""}
                      </option>
                    ))}
                  </SelectField>
                </FieldStack>
                <FieldStack label="Working directory" htmlFor="task-new-workspace" className="task-field">
                  <SelectField
                    id="task-new-workspace"
                    value={workspace}
                    onChange={(event) => setWorkspace(event.target.value)}
                  >
                    <option value="scratch">Scratch (auto-cleaned)</option>
                    <option value="worktree">Git worktree</option>
                    <option value="dir">Existing directory</option>
                  </SelectField>
                </FieldStack>
              </div>
              {workspace !== "scratch" ? (
                <FieldStack label={<>Path <span className="faint">(optional)</span></>} htmlFor="task-new-path" className="task-field">
                  <TextField
                    id="task-new-path"
                    placeholder={workspace === "dir" ? "/abs/path/to/dir" : "wt/feature-branch"}
                    value={workspacePath}
                    maxLength={400}
                    onChange={(event) => setWorkspacePath(event.target.value)}
                  />
                </FieldStack>
              ) : null}
              <FieldStack label={<>Skills <span className="faint">(optional)</span></>} htmlFor="task-new-skills" className="task-field">
                <TextField
                  id="task-new-skills"
                  placeholder="translation, github-code-review"
                  value={skills}
                  maxLength={2000}
                  onChange={(event) => setSkills(event.target.value)}
                />
              </FieldStack>
              {parentOptions.length > 0 ? (
                <FieldStack label={<>Depends on <span className="faint">(optional)</span></>} htmlFor="task-new-parent" className="task-field">
                  <SelectField id="task-new-parent" value={parentId} onChange={(event) => setParentId(event.target.value)}>
                    <option value="">No dependency</option>
                    {parentOptions.slice(0, 200).map((task) => (
                      <option key={taskKey(task)} value={task.id}>{task.title.slice(0, 80)}</option>
                    ))}
                  </SelectField>
                </FieldStack>
              ) : null}
              <label className="task-check">
                <input type="checkbox" checked={highPriority} onChange={(event) => setHighPriority(event.target.checked)} />
                <span>Run this ahead of the queue</span>
              </label>
            </details>
            {error ? <p className="task-form-error" role="alert">{error}</p> : null}
            <div className="dialog-actions">
              <Dialog.Close asChild>
                <button className="ghost-button" type="button">Cancel</button>
              </Dialog.Close>
              <button className="primary-button" type="submit" disabled={!description.trim() || submitting}>
                {submitting ? <LoaderCircle className="spin" size={15} /> : <Plus size={15} />} Create task
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
