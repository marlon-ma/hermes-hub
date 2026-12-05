"use client";

import { Briefcase, MapPin } from "lucide-react";
import { useMemo } from "react";
import { EmptyState } from "@/components/ui";
import {
  JOB_HUNT_COLUMNS,
  JOB_HUNT_STATUS_LABELS,
  type JobHuntApplication,
  type JobHuntStatus,
} from "@/lib/hermes/job-hunt-types";

/** Where a status sits on the board. Built once from the column definition so
 *  a new status cannot silently vanish from the UI. */
const COLUMN_OF = new Map<JobHuntStatus, string>(
  JOB_HUNT_COLUMNS.flatMap((column) =>
    column.statuses.map((status) => [status, column.key] as [JobHuntStatus, string])),
);

function relative(iso: string | null): string {
  if (!iso) return "";
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const minutes = Math.round((Date.now() - then) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

export function JobHuntPipeline({
  applications,
  hasProfile,
  onOpen,
  onGoToSetup,
}: {
  applications: JobHuntApplication[];
  hasProfile: boolean;
  onOpen: (id: string) => void;
  onGoToSetup: () => void;
}) {
  const columns = useMemo(() => {
    const grouped = new Map<string, JobHuntApplication[]>(
      JOB_HUNT_COLUMNS.map((column) => [column.key, []]),
    );
    for (const application of applications) {
      const key = COLUMN_OF.get(application.status);
      if (key) grouped.get(key)?.push(application);
    }
    return JOB_HUNT_COLUMNS.map((column) => ({
      ...column,
      items: grouped.get(column.key) ?? [],
    }));
  }, [applications]);

  if (!hasProfile) {
    return (
      <EmptyState
        tone="raised"
        className="job-hunt-empty"
        icon={<Briefcase aria-hidden="true" />}
        title={<h2 className="job-hunt-empty-title">Nothing to hunt with yet</h2>}
        description="Add your resume, say what you are looking for, and list the company job boards to watch. The pipeline runs from there."
        actions={<button type="button" className="primary-button" onClick={onGoToSetup}>Open Setup</button>}
      />
    );
  }

  if (applications.length === 0) {
    return (
      <EmptyState
        tone="raised"
        className="job-hunt-empty"
        icon={<Briefcase aria-hidden="true" />}
        title={<h2 className="job-hunt-empty-title">No openings found yet</h2>}
        description="The next run reads every board on your watchlist. Use Dry run to see what it would find and tailor without sending anything."
      />
    );
  }

  return (
    <div className="job-hunt-board">
      {columns.map((column) => (
        <section key={column.key} className="job-hunt-column" data-column={column.key}>
          <header className="job-hunt-column-head">
            <div>
              <h2>{column.label}</h2>
              <p className="faint small">{column.hint}</p>
            </div>
            <span className="job-hunt-column-count">{column.items.length}</span>
          </header>
          <div className="job-hunt-column-body">
            {column.items.length === 0 ? (
              <p className="faint small job-hunt-column-empty">Empty</p>
            ) : (
              column.items.map((application) => (
                <ApplicationCard
                  key={application.id}
                  application={application}
                  onOpen={onOpen}
                />
              ))
            )}
          </div>
        </section>
      ))}
    </div>
  );
}

function ApplicationCard({
  application,
  onOpen,
}: {
  application: JobHuntApplication;
  onOpen: (id: string) => void;
}) {
  const posting = application.posting;
  const timestamp = application.appliedAt ?? application.updatedAt;
  return (
    <button
      type="button"
      className="job-hunt-card"
      data-status={application.status}
      onClick={() => onOpen(application.id)}
    >
      <span className="job-hunt-card-head">
        <span className="job-hunt-card-company">{posting?.company ?? "Unknown company"}</span>
        {application.matchScore === null ? null : (
          <span className="job-hunt-score" data-band={scoreBand(application.matchScore)}>
            {application.matchScore}
          </span>
        )}
      </span>
      <span className="job-hunt-card-title">{posting?.title ?? "Untitled role"}</span>
      <span className="job-hunt-card-meta">
        {posting?.location ? (
          <span><MapPin aria-hidden="true" size={11} /> {posting.location}</span>
        ) : null}
        <span className="job-hunt-card-status">{JOB_HUNT_STATUS_LABELS[application.status]}</span>
        <span>{relative(timestamp)}</span>
      </span>
    </button>
  );
}

function scoreBand(score: number): "high" | "mid" | "low" {
  if (score >= 80) return "high";
  if (score >= 60) return "mid";
  return "low";
}
