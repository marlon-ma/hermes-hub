"use client";

import { CircleAlert, CircleCheck, CircleDot, LoaderCircle } from "lucide-react";
import type { JobHuntRun } from "@/lib/hermes/job-hunt-types";
import { EmptyState, Panel, Pill, Tile, TileList } from "@/components/ui";

const COUNT_LABELS: Array<{ key: string; label: string }> = [
  { key: "discovered", label: "found" },
  { key: "scored", label: "scored" },
  { key: "tailored", label: "tailored" },
  { key: "applied", label: "applied" },
  { key: "skipped", label: "skipped" },
  { key: "failed", label: "failed" },
];

/** "Sep 6, 2026, 7:25 PM" — seconds are noise in a run history. */
function formatRunTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function duration(run: JobHuntRun): string | null {
  if (!run.startedAt || !run.finishedAt) return null;
  const seconds = Math.round((Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 1000);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return seconds < 90 ? `${seconds}s` : `${Math.round(seconds / 60)}m`;
}

/** Run history: what each pass of the pipeline actually did. The counts are the
 *  point — "31 found, 3 applied" is the honest summary of a day's work. */
export function JobHuntRunLog({ runs }: { runs: JobHuntRun[] }) {
  if (runs.length === 0) {
    return (
      <EmptyState
        tone="raised"
        className="job-hunt-empty"
        icon={<CircleDot aria-hidden="true" />}
        title={<h2 className="job-hunt-empty-title">No runs yet</h2>}
        description="Run now, or wait for tomorrow morning's scheduled pass."
      />
    );
  }

  return (
    <Panel pad="sm">
      <TileList as="ul" className="job-hunt-runs">
        {runs.map((run, index) => {
          const elapsed = duration(run);
          return (
            <li key={run.id} data-status={run.status}>
              <Tile
                static
                index={index}
                align="start"
                className="job-hunt-run"
                data-status={run.status}
                leading={<RunIcon status={run.status} />}
                leadingTone={RUN_TONE[run.status]}
                title={
                  <>
                    {formatRunTime(run.createdAt)}
                    {run.dryRun ? <Pill>Dry run</Pill> : null}
                    <span className="faint small job-hunt-run-trigger">{run.trigger === "scheduled" ? "scheduled" : "started by you"}</span>
                  </>
                }
                description={
                  <span className="job-hunt-run-counts">
                    {COUNT_LABELS.filter(({ key }) => typeof run.counts[key] === "number").map(
                      ({ key, label }) => (
                        <span key={key}>
                          <strong>{run.counts[key]}</strong> {label}
                        </span>
                      ),
                    )}
                    {elapsed ? <span className="faint">in {elapsed}</span> : null}
                  </span>
                }
                meta={run.error ? <span className="job-hunt-run-error">{run.error}</span> : undefined}
              />
            </li>
          );
        })}
      </TileList>
    </Panel>
  );
}

const RUN_TONE: Partial<Record<JobHuntRun["status"], "positive" | "attention" | "info">> = {
  done: "positive",
  failed: "attention",
  running: "info",
  queued: "info",
};

function RunIcon({ status }: { status: JobHuntRun["status"] }) {
  if (status === "running" || status === "queued") {
    return <LoaderCircle className="spin" aria-hidden="true" size={15} />;
  }
  if (status === "failed") return <CircleAlert aria-hidden="true" size={15} />;
  if (status === "done") return <CircleCheck aria-hidden="true" size={15} />;
  return <CircleDot aria-hidden="true" size={15} />;
}
