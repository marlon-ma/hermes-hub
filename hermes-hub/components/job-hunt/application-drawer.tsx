"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { CircleAlert, ExternalLink, FileText, ShieldCheck, X } from "lucide-react";
import { useState } from "react";
import { Panel, TextAreaField } from "@/components/ui";
import {
  JOB_HUNT_STATUS_LABELS,
  type JobHuntApplication,
  type JobHuntEvent,
} from "@/lib/hermes/job-hunt-types";

/**
 * One application, end to end: why it scored the way it did, what resume went
 * out, and the proof it was actually submitted.
 *
 * The pipeline sends without asking first, so this drawer is the accountability
 * surface — it has to show the person exactly what was said in their name.
 */
export function JobHuntApplicationDrawer({
  application,
  baseResume,
  events,
  onChanged,
  onClose,
}: {
  application: JobHuntApplication;
  baseResume: string | null;
  events: JobHuntEvent[];
  onChanged: (application: JobHuntApplication) => void;
  onClose: () => void;
}) {
  const [note, setNote] = useState(application.ownerNote ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showBase, setShowBase] = useState(false);
  const posting = application.posting;

  async function patch(body: Record<string, unknown>) {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/personal/job-hunt/applications/${application.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = (await response.json()) as {
        application?: JobHuntApplication;
        error?: string;
      };
      if (!response.ok || !payload.application) {
        setError(payload.error ?? "That change did not stick.");
        return;
      }
      onChanged(payload.application);
    } catch {
      setError("That change did not stick.");
    } finally {
      setBusy(false);
    }
  }

  const resume = showBase ? baseResume : application.tailoredResumeMarkdown ?? baseResume;
  const terminal = application.status === "withdrawn" || application.status === "rejected";

  return (
    <Dialog.Root defaultOpen onOpenChange={(open) => { if (!open) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog-content task-drawer" aria-describedby={undefined}>
          <div className="task-drawer-head">
            <div className="task-drawer-heading">
              <Dialog.Title className="task-drawer-title">
                {posting?.title ?? "Untitled role"}
              </Dialog.Title>
              <p className="task-drawer-sub">
                {posting?.company ?? "Unknown company"}
                {posting?.location ? ` · ${posting.location}` : ""}
                {` · ${JOB_HUNT_STATUS_LABELS[application.status]}`}
              </p>
            </div>
            <Dialog.Close asChild>
              <button type="button" className="icon-button" aria-label="Close">
                <X aria-hidden="true" size={16} />
              </button>
            </Dialog.Close>
          </div>

          <div className="task-drawer-content">
            {application.error ? (
              <p className="job-hunt-drawer-alert">
                <CircleAlert aria-hidden="true" size={15} /> {application.error}
              </p>
            ) : null}

            <Section title="Match">
              <div className="job-hunt-drawer-score">
                <span className="job-hunt-score" data-band={band(application.matchScore)}>
                  {application.matchScore ?? "–"}
                </span>
                <p className="muted small">
                  {application.scoreRationale ?? "Not scored yet."}
                </p>
              </div>
              {application.skipReason ? (
                <p className="faint small">{application.skipReason}</p>
              ) : null}
              {posting?.url ? (
                <a className="job-hunt-drawer-link" href={posting.url} target="_blank" rel="noreferrer">
                  <ExternalLink aria-hidden="true" size={13} /> Open the posting
                </a>
              ) : null}
            </Section>

            {application.appliedAt ? (
              <Section title="What was sent">
                <p className="small job-hunt-sent">
                  <ShieldCheck aria-hidden="true" size={13} />
                  {application.appliedVia === "email"
                    ? "Emailed"
                    : "Submitted through the company's application form"}{" "}
                  on {new Date(application.appliedAt).toLocaleString()}.
                </p>
                <Evidence evidence={application.evidence} />
              </Section>
            ) : null}

            {resume ? (
              <Section
                title="Resume"
                action={
                  application.tailoredResumeMarkdown && baseResume ? (
                    <button
                      type="button"
                      className="ghost-button small"
                      onClick={() => setShowBase((current) => !current)}
                    >
                      {showBase ? "Show tailored" : "Show base"}
                    </button>
                  ) : null
                }
              >
                <pre className="job-hunt-resume">{resume}</pre>
              </Section>
            ) : null}

            {application.coverLetter ? (
              <Section title="Cover letter">
                <pre className="job-hunt-resume">{application.coverLetter}</pre>
              </Section>
            ) : null}

            <Section title="Timeline">
              {events.length === 0 ? (
                <p className="faint small">Nothing recorded yet.</p>
              ) : (
                <ul className="job-hunt-timeline">
                  {events.map((event) => (
                    <li key={event.id}>
                      <span className="job-hunt-timeline-kind">{event.kind.replace(/_/g, " ")}</span>
                      <span>{event.summary}</span>
                      <span className="faint small">
                        {new Date(event.createdAt).toLocaleString()}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Section>

            <Section title="Your note">
              <TextAreaField
                aria-label="Your note"
                value={note}
                onChange={(event) => setNote(event.target.value)}
                placeholder="Recruiter screen booked for Thursday…"
                rows={3}
              />
              <div className="job-hunt-drawer-actions">
                <button
                  type="button"
                  className="soft-button"
                  disabled={busy || note === (application.ownerNote ?? "")}
                  onClick={() => patch({ ownerNote: note })}
                >
                  Save note
                </button>
                {terminal ? null : (
                  <button
                    type="button"
                    className="ghost-button"
                    disabled={busy}
                    onClick={() => patch({ withdraw: true })}
                    title={
                      application.appliedAt
                        ? "Stops follow-ups and closes the card. It does not unsend the application."
                        : "Takes it off the board so the pipeline leaves it alone."
                    }
                  >
                    Withdraw
                  </button>
                )}
              </div>
              {error ? <p className="job-hunt-drawer-alert">{error}</p> : null}
            </Section>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Section({
  title,
  action,
  children,
}: {
  title: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <Panel as="section" tone="soft" pad="sm" className="job-hunt-drawer-section">
      <div className="panel-heading">
        <span className="panel-title">{title}</span>
        {action}
      </div>
      {children}
    </Panel>
  );
}

/** Evidence is a small, open-ended bag written by the pipeline. Render what is
 *  recognisable and list the rest rather than hiding it. */
function Evidence({ evidence }: { evidence: Record<string, unknown> }) {
  const entries = Object.entries(evidence).filter(([, value]) => typeof value === "string");
  if (entries.length === 0) return <p className="faint small">No confirmation was captured.</p>;
  return (
    <ul className="job-hunt-evidence">
      {entries.map(([key, value]) => (
        <li key={key}>
          <FileText aria-hidden="true" size={12} />
          <span className="faint small">{key.replace(/_/g, " ")}</span>
          <code>{String(value)}</code>
        </li>
      ))}
    </ul>
  );
}

function band(score: number | null): "high" | "mid" | "low" {
  if (score === null) return "low";
  if (score >= 80) return "high";
  if (score >= 60) return "mid";
  return "low";
}
