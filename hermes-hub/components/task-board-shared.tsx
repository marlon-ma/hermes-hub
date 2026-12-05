"use client";

import { CircleAlert, CircleCheck, CircleDot, LoaderCircle, Pause } from "lucide-react";
import type { KanbanDetail, KanbanRun, KanbanStatus, KanbanTask } from "@/lib/hermes/kanban-types";

/**
 * Small helpers the board and the drawer both need. The drawer is loaded on
 * demand (it carries the markdown renderer and the attachment viewers), so
 * anything shared lives here rather than in either bundle.
 */

export type TaskAction =
  | "comment" | "unblock" | "archive" | "specify" | "reassign"
  | "request-review" | "request-changes" | "reopen-review"
  | "complete" | "block" | "promote" | "schedule" | "reclaim" | "delete";

export type TaskOpOptions = { text?: string; assignee?: string; kind?: string };

export const BLOCK_LABELS: Record<string, string> = {
  capability: "Missing a capability", dependency: "Waiting on another task",
  needs_input: "Needs your input", transient: "Temporary failure",
};

export function StatusIcon({ status }: { status: KanbanStatus }) {
  if (status === "running") return <LoaderCircle className="spin" size={14} />;
  if (status === "done") return <CircleCheck size={14} />;
  if (status === "blocked") return <CircleAlert size={14} />;
  if (status === "triage") return <Pause size={14} />;
  return <CircleDot size={14} />;
}

export function relative(iso: string | null): string | null {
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

/** Readable agent name for the reassign picker: "default" is My Saad,
 *  profile slugs like "fintech-pulse" read as "Fintech Pulse". */
export function agentLabel(name: string): string {
  if (name === "default") return "My Saad";
  if (name === "none") return "Unassigned";
  return name.replace(/[-_]/g, " ").replace(/\b\w/g, (character) => character.toUpperCase());
}

export function taskTime(task: KanbanTask): string | null {
  return relative(task.completedAt ?? task.startedAt ?? task.createdAt);
}

export function runDuration(run: KanbanRun): string | null {
  if (!run.startedAt) return null;
  const start = new Date(run.startedAt).getTime();
  const end = run.finishedAt ? new Date(run.finishedAt).getTime() : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  const seconds = Math.round((end - start) / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m${seconds % 60 ? ` ${seconds % 60}s` : ""}`;
}

export function formatTotalDuration(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${Math.round(seconds % 60)}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 || value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

export function taskKey(task: KanbanTask): string {
  return task.board && task.board !== "default" ? `${task.runtimeId}:${task.board}:${task.id}` : `${task.runtimeId}:${task.id}`;
}

/** Pinned native review transitions; a waiting review is not a claimed reviewer. */
export function nativeReviewActions(task: Pick<KanbanTask, "status">, detail: KanbanDetail | null) {
  const latest = detail?.runs.reduce<KanbanRun | null>((current, run) => !current || run.runRef > current.runRef ? run : current, null);
  const changes = task.status === "running" && latest?.status === "running"
    && Boolean(detail?.events.some((event) => event.kind === "review_requested"))
    && Boolean(detail?.events.some((event) => event.kind === "claimed" && event.runId === latest.runRef && event.payload?.source_status === "review"));
  return { request: task.status === "ready", changes, reopen: task.status === "review" };
}
