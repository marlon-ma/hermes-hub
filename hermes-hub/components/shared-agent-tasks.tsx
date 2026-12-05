"use client";

import { CircleAlert, LoaderCircle } from "lucide-react";
import { useRef, useState } from "react";
import { StatusIcon } from "@/components/task-board-shared";
import { Panel } from "@/components/ui";
import { KANBAN_STATUS_LABELS, type KanbanStatus } from "@/lib/hermes/kanban-types";

export type SharedAgentTask = {
  completedAt: string | null;
  createdAt: string | null;
  result: string | null;
  runtimeId: string;
  status: string;
  syncedAt: string | null;
  taskId: string;
  title: string;
};

type RunSummary = {
  error: string | null;
  outcome: string | null;
  runRef: number;
  status: string;
  summary: string | null;
};

type TaskDetail = {
  comments: { body: string; createdAt: string | null }[];
  events: { createdAt: string | null; kind: string; payload?: Record<string, unknown> }[];
  runs: RunSummary[];
};

function formatTime(value: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString();
}

function statusLabel(status: string): string {
  return KANBAN_STATUS_LABELS[status as keyof typeof KANBAN_STATUS_LABELS] ?? status;
}

function knownStatus(status: string): KanbanStatus {
  return status in KANBAN_STATUS_LABELS ? (status as KanbanStatus) : "todo";
}

export function SharedAgentTasks({ tasks }: { tasks: SharedAgentTask[] }) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [details, setDetails] = useState<Record<string, TaskDetail | null>>({});
  const [loadingIds, setLoadingIds] = useState<Set<string>>(new Set());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const requests = useRef(new Set<string>());

  const taskKey = (task: SharedAgentTask) => `${task.runtimeId}:${task.taskId}`;
  async function openTask(task: SharedAgentTask, retry = false) {
    const key = taskKey(task);
    if (!retry && expandedId === key) {
      setExpandedId(null);
      return;
    }
    setExpandedId(key);
    if (key in details || requests.current.has(key)) return;
    requests.current.add(key);
    setErrors((current) => { const next = { ...current }; delete next[key]; return next; });
    setLoadingIds((current) => new Set(current).add(key));
    try {
      const response = await fetch(
        `/api/tasks/${encodeURIComponent(task.taskId)}?runtimeId=${encodeURIComponent(task.runtimeId)}`,
        { headers: { accept: "application/json" }, cache: "no-store" },
      );
      const body = await response.json().catch(() => undefined) as { detail?: TaskDetail; error?: string } | undefined;
      if (!response.ok || !body?.detail) throw new Error(body?.error ?? "Task detail could not be loaded.");
      setDetails((current) => ({ ...current, [key]: body.detail! }));
    } catch (failure) {
      setErrors((current) => ({ ...current, [key]: failure instanceof Error ? failure.message : "Task detail could not be loaded." }));
    } finally {
      requests.current.delete(key);
      setLoadingIds((current) => { const next = new Set(current); next.delete(key); return next; });
    }
  }

  return (
    <Panel as="section" pad="none" className="shared-tasks-panel">
      <div className="agent-detail-panel shared-tasks-head">
        <span className="agent-detail-icon"><CircleAlert size={20} /></span>
        <div><span className="eyebrow">Shared tasks</span><h2>Task board</h2></div>
        <span className="ui-section-count shared-tasks-count">{tasks.length}</span>
      </div>
      <div className="shared-tasks-list ui-tile-list">
        {tasks.map((task) => {
          const key = taskKey(task);
          const detail = details[key];
          const loading = loadingIds.has(key);
          const open = expandedId === key;
          return (
            <div className="shared-task" data-open={open || undefined} key={key}>
              <button
                aria-controls={`shared-task-detail-${key}`}
                aria-expanded={open}
                className="shared-task-row ui-tile"
                data-size="sm"
                data-selected={open || undefined}
                type="button"
                onClick={() => void openTask(task)}
              >
                <span className="ui-tile-leading task-status" data-status={task.status} title={statusLabel(task.status)}>
                  <StatusIcon status={knownStatus(task.status)} />
                </span>
                <span className="ui-tile-body">
                  <span className="sr-only">{statusLabel(task.status)}</span>
                  <span className="ui-tile-title shared-task-title">{task.title}</span>
                </span>
                <span className="ui-tile-trailing">
                  <span className="faint small">{formatTime(task.createdAt ?? task.syncedAt)}</span>
                  {loading ? (
                    <>
                      <LoaderCircle aria-hidden="true" className="spin" size={14} />
                      <span className="sr-only" role="status">Loading task detail</span>
                    </>
                  ) : null}
                </span>
              </button>
              {open ? (
                <div className="shared-task-detail ui-well" data-pad="md" id={`shared-task-detail-${key}`}>
                  {errors[key] ? <p className="shared-task-error" role="alert">{errors[key]} <button className="task-inline-link" type="button" onClick={() => void openTask(task, true)}>Retry</button></p> : null}
                  {task.result ? (
                    <div className="shared-task-result"><strong>Result</strong><p>{task.result}</p></div>
                  ) : null}
                  {detail ? (
                    <>
                      {detail.runs.length > 0 ? (
                        <div className="shared-task-runs">
                          <strong>Runs</strong>
                          {detail.runs.map((run) => (
                            <div className="shared-task-run" key={run.runRef}>
                              <span className="faint small">#{run.runRef} · {run.status}{run.outcome ? ` · ${run.outcome}` : ""}</span>
                              {run.summary ? <p>{run.summary}</p> : null}
                              {run.error ? <p className="shared-task-error">{run.error}</p> : null}
                            </div>
                          ))}
                        </div>
                      ) : null}
                      {detail.events.length > 0 ? (
                        <div className="shared-task-runs">
                          <strong>Events</strong>
                          {detail.events.slice(0, 12).map((event, index) => (
                            <div className="shared-task-run" key={index}>
                              <span className="faint small">{event.kind}{event.createdAt ? ` · ${formatTime(event.createdAt)}` : ""}</span>
                              {typeof event.payload?.summary === "string" ? <p>{event.payload.summary}</p> : null}
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </>
                  ) : (
                    <p className="faint small">{loading ? "Loading task history…" : errors[key] ? "Your task stays available while the details reconnect." : "No task history yet."}</p>
                  )}
                </div>
              ) : null}
            </div>
          );
        })}
        {tasks.length === 0 ? (
          <p className="faint shared-tasks-empty">No tasks have been shared for this agent yet.</p>
        ) : null}
      </div>

    </Panel>
  );
}
