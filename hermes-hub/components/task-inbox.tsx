"use client";

import {
  Archive, ChevronDown, CircleAlert, LoaderCircle, MessageSquareReply, RotateCcw,
} from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Pill, StatusDot, Tile } from "@/components/ui";
import {
  BLOCK_LABELS, agentLabel, relative, taskKey, taskTime, type TaskAction,
} from "@/components/task-board-shared";
import { attachmentKind } from "@/lib/hermes/attachment-kind";
import { isTaskWaiting, resultSnippet } from "@/lib/hermes/board-sections";
import { KANBAN_STATUS_LABELS, TASK_ORIGIN_LABELS, taskOrigin, type KanbanStatus, type KanbanTask } from "@/lib/hermes/kanban-types";

/**
 * The inbox half of the board: a section is a heading, a count and a list of
 * tiles, folding to one line when there is nothing in it. Tiles are compact
 * on purpose; the drawer is where a card opens up. Nothing here draws a rule:
 * sections separate by whitespace, tiles by tone.
 */

export function TaskSection({
  id, label, hint, count, tone, defaultOpen = true, action, children, empty,
}: {
  id: string;
  label: string;
  hint?: string;
  count: number;
  tone?: "attention" | "positive" | "info" | "quiet";
  defaultOpen?: boolean;
  action?: ReactNode;
  children: ReactNode;
  empty?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  useEffect(() => {
    const restore = window.setTimeout(() => {
      try {
        const stored = window.localStorage.getItem(`hub.tasks.section.${id}`);
        setOpen(stored === null ? defaultOpen : stored === "1");
      } catch { /* Keep the default if storage is unavailable. */ }
    }, 0);
    return () => window.clearTimeout(restore);
  }, [id, defaultOpen]);
  const toggle = () => {
    setOpen((current) => {
      try {
        window.localStorage.setItem(`hub.tasks.section.${id}`, current ? "0" : "1");
      } catch {
        // Private mode / quota: the fold just won't survive reloads.
      }
      return !current;
    });
  };
  return (
    <section className="task-section" data-section={id} data-count={count} data-tone={tone ?? "quiet"} data-open={open || undefined} aria-labelledby={`task-section-${id}`}>
      <header className="ui-section-head task-section-head">
        <h2 className="ui-section-title task-section-heading" id={`task-section-${id}`}>
          <button
            aria-controls={`task-section-body-${id}`}
            aria-expanded={open}
            className="ui-section-toggle task-section-toggle"
            onClick={toggle}
            type="button"
          >
            <ChevronDown aria-hidden="true" />
            <span className="task-section-label">{label}</span>
            <span className="ui-section-count task-section-count" aria-label={`${count} item${count === 1 ? "" : "s"}`}>{count}</span>
            {hint ? <span className="ui-section-hint task-section-hint">{hint}</span> : null}
          </button>
        </h2>
        {action ? <span className="ui-section-actions task-section-actions">{action}</span> : null}
      </header>
      {open ? (
        <div className="task-section-body" id={`task-section-body-${id}`}>
          {count === 0 && empty ? <p className="task-section-empty">{empty}</p> : children}
        </div>
      ) : null}
    </section>
  );
}

const STATUS_TONE: Partial<Record<KanbanStatus, "positive" | "info" | "attention" | "accent" | "muted">> = {
  done: "positive", running: "info", blocked: "attention", triage: "accent", archived: "muted",
};

/** One tile. The status dot in the leading slot carries the state; the body
 *  says what, who, when and, for finished work, the first line of the result;
 *  deliverable formats sit on the right as pills. */
export function InboxCard({
  task, index, moving, fresh, titles, onOpen,
}: {
  task: KanbanTask;
  index: number;
  moving: boolean;
  /** Finished since the person last looked at the board. */
  fresh?: boolean;
  titles?: Map<string, string>;
  onOpen: () => void;
}) {
  const origin = taskOrigin(task);
  const when = taskTime(task);
  const snippet = task.status === "done" && !task.swarmPlanning ? resultSnippet(task.result ?? task.latestSummary) : null;
  const parents = (task.parents ?? []).map((id) => titles?.get(taskKey({ ...task, id })) ?? id);
  const kinds = [...new Set(task.attachments.map((attachment) => attachmentKind(attachment.name).label))].slice(0, 4);
  const waiting = isTaskWaiting(task);
  const blockReason = waiting ? task.blockReason : null;
  const failure = task.lastFailureError && task.status !== "done" ? task.lastFailureError : null;
  const state = moving ? "Updating…"
    : waiting ? BLOCK_LABELS[task.blockKind ?? ""] ?? "Waiting"
      : task.consecutiveFailures > 0 && task.status === "ready" ? "Queued for retry"
        : task.swarmPlanning ? "Plan created" : KANBAN_STATUS_LABELS[task.status];
  return (
    <Tile
      className="inbox-card"
      data-status={task.status}
      data-moving={moving || undefined}
      data-fresh={fresh || undefined}
      index={Math.min(index, 8)}
      raised
      align="start"
      onClick={onOpen}
      leading={<StatusDot tone={STATUS_TONE[task.status]} live={task.status === "running"} />}
      leadingTone="bare"
      title={(
        <>
          {task.priority >= 5 ? <span className="inbox-card-priority" title={`Priority ${task.priority}`}>!</span> : null}
          {/* The fresh dot rides inline after the last word so a wrapped
              title never strands it on a line of its own. */}
          <span className="inbox-card-title">{task.title}{fresh ? <span className="inbox-card-fresh" aria-label="New since your last visit" /> : null}</span>
        </>
      )}
      description={snippet || blockReason || failure ? (
        <>
          {snippet ? <span className="inbox-card-snippet">{snippet}</span> : null}
          {blockReason ? <span className="inbox-card-reason">{blockReason}</span> : null}
          {failure ? <span className="inbox-card-reason">{failure}</span> : null}
        </>
      ) : undefined}
      meta={(
        <>
          <span className="inbox-card-state">{state}</span>
          <span className="inbox-card-agent">{task.assignee ? agentLabel(task.assignee) : "Unassigned"}</span>
          {origin ? <span>{TASK_ORIGIN_LABELS[origin]}</span> : null}
          {when ? <span>{when}</span> : null}
          {parents.length > 0 ? <span title={`Under: ${parents.join(", ")}`}>↳ {parents[0]}</span> : null}
          {task.children?.length ? <span>{task.children.length} subtask{task.children.length > 1 ? "s" : ""}</span> : null}
        </>
      )}
      trailing={kinds.length > 0 ? (
        <span className="inbox-card-kinds">
          {kinds.map((kind) => <Pill className="task-attachment-badge" key={kind}>{kind}</Pill>)}
          {task.attachments.length > kinds.length ? <span className="faint">+{task.attachments.length - kinds.length}</span> : null}
        </span>
      ) : undefined}
    />
  );
}

/** A "Needs you" row: the ask in one line, plus the one action that clears it. */
export function NeedsYouRow({
  task, index, moving, onOpen, onAct,
}: {
  task: KanbanTask;
  index: number;
  moving: boolean;
  onOpen: () => void;
  onAct: (action: TaskAction) => void;
}) {
  const blocked = task.status === "blocked" || (task.status === "triage" && !!task.blockKind);
  const needsInput = blocked && (task.blockKind === "needs_input");
  // A failing card that is still queued gets pushed back to the front of the
  // queue: promote lifts todo/triage to ready; unblock releases a scheduled
  // card (and is a harmless no-op on one that is already ready).
  const retryAction: TaskAction = task.status === "todo" || task.status === "triage" ? "promote" : "unblock";
  const reason = blocked
    ? task.blockReason ?? BLOCK_LABELS[task.blockKind ?? ""] ?? "Waiting on a decision."
    : task.lastFailureError ?? `${task.consecutiveFailures} failed attempt${task.consecutiveFailures === 1 ? "" : "s"}`;
  const kindLabel = blocked
    ? BLOCK_LABELS[task.blockKind ?? ""] ?? "Blocked"
    : `Failing · ${task.consecutiveFailures}×`;
  return (
    <div className="needs-row ui-panel ui-rise" data-pad="none" data-moving={moving || undefined} style={{ "--i": Math.min(index, 8) } as React.CSSProperties}>
      <button className="needs-row-main" onClick={onOpen} type="button">
        <span className="needs-row-kind ui-pill" data-tone="attention">
          {blocked ? <CircleAlert size={12} /> : <RotateCcw size={12} />}
          {kindLabel}
        </span>
        <span className="needs-row-title">{task.title}</span>
        <span className="needs-row-reason">
          {reason}
          {needsInput ? " Review the blocker before retrying." : ""}
        </span>
        <span className="needs-row-meta">
          {task.assignee ? agentLabel(task.assignee) : "Unassigned"}
          {" · "}
          {relative(task.startedAt ?? task.createdAt) ?? ""}
        </span>
      </button>
      <span className="needs-row-actions">
        {needsInput ? (
          <>
            <button
              className="primary-button"
              disabled={moving}
              onClick={onOpen}
              type="button"
              title="Your comment in the thread is what unblocks this card"
            >
              <MessageSquareReply size={14} /> Reply
            </button>
            <button
              className="ghost-button"
              disabled={moving}
              onClick={() => onAct("unblock")}
              type="button"
              title="Send it back to the queue without answering"
            >
              {moving ? <LoaderCircle className="spin" size={14} /> : <RotateCcw size={14} />} Unblock
            </button>
          </>
        ) : blocked ? (
          <button className="primary-button" disabled={moving} onClick={() => onAct("unblock")} type="button">
            {moving ? <LoaderCircle className="spin" size={14} /> : <RotateCcw size={14} />} Unblock
          </button>
        ) : (
          <>
            <button
              className="secondary-button"
              disabled={moving}
              onClick={() => onAct(retryAction)}
              type="button"
              title="Put it back at the front of the queue for another attempt"
            >
              {moving ? <LoaderCircle className="spin" size={14} /> : <RotateCcw size={14} />} Retry
            </button>
            <button className="ghost-button" disabled={moving} onClick={() => onAct("archive")} type="button" title="Stop retrying and put it away">
              <Archive size={14} /> Archive
            </button>
          </>
        )}
      </span>
    </div>
  );
}

export function cardKey(task: KanbanTask): string {
  return taskKey(task);
}
