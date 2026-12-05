"use client";

import { ArrowUpRight, Repeat } from "lucide-react";
import { Tile } from "@/components/ui";
import { BLOCK_LABELS, agentLabel, relative } from "@/components/task-board-shared";
import { resultSnippet, type RoutineSeries, type RunOutcome } from "@/lib/hermes/board-sections";
import type { KanbanTask } from "@/lib/hermes/kanban-types";

/**
 * The routines ledger: one tile per recurring job. A daily digest used to add
 * a Done card every morning forever; here it is a single row with its last
 * seven outcomes as dots, the newest run's state, and one click to open it.
 */

const OUTCOME_LABELS: Record<RunOutcome, string> = {
  ok: "completed", failed: "failed", live: "running now", pending: "waiting",
};

function stateLabel(latest: KanbanTask): string {
  if (latest.status === "running") return "Running now";
  if (latest.status === "blocked") return latest.blockReason ?? BLOCK_LABELS[latest.blockKind ?? ""] ?? "Waiting";
  if (latest.status === "done") return latest.lastFailureError ? "Finished with errors" : "Finished";
  if (latest.status === "scheduled") return "Scheduled";
  if (latest.consecutiveFailures > 0) return `Retrying · ${latest.consecutiveFailures} failed`;
  return "Queued";
}

export function RoutineRow({ series, index, onOpen }: {
  series: RoutineSeries;
  index: number;
  onOpen: (task: KanbanTask) => void;
}) {
  const { latest, runs, outcomes } = series;
  const lastAt = latest.completedAt ?? latest.startedAt ?? latest.createdAt;
  return (
    <Tile
      className="routine-row"
      data-state={latest.status}
      index={Math.min(index, 8)}
      raised
      onClick={() => onOpen(latest)}
      aria-label={`${series.title} — browse ${runs.length} execution${runs.length === 1 ? "" : "s"} and their results`}
      leading={<Repeat size={16} />}
      leadingTone={latest.status === "running" ? "info" : latest.status === "blocked" ? "attention" : "accent"}
      title={<span className="routine-row-title">{series.title}</span>}
      description={<span className="routine-row-preview">{resultSnippet(latest.result ?? latest.latestSummary, 130) ?? stateLabel(latest)}</span>}
      clamp={1}
      meta={(
        <>
          <span>{series.assignee ? agentLabel(series.assignee) : "Unassigned"}</span>
          <span>{stateLabel(latest)}</span>
          {lastAt ? <span>{relative(lastAt)}</span> : null}
          <span className="routine-row-dots" aria-label={`Last ${outcomes.length} runs: ${outcomes.map((outcome) => OUTCOME_LABELS[outcome]).join(", ")}`}>
            {[...outcomes].reverse().map((outcome, dotIndex) => (
              <span className="routine-dot" data-outcome={outcome} key={dotIndex} />
            ))}
          </span>
        </>
      )}
      trailing={(
        <>
          <span className="routine-row-count">{runs.length} run{runs.length === 1 ? "" : "s"}</span>
          <ArrowUpRight size={15} className="routine-row-arrow" aria-hidden="true" />
        </>
      )}
    />
  );
}
