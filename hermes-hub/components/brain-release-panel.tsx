"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { BookOpenCheck, FlaskConical, LoaderCircle, PackagePlus, Rocket, RotateCcw } from "lucide-react";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { useAdaptivePoll } from "@/components/use-adaptive-poll";
import {
  ITEM_KIND_COPY,
  ITEM_KINDS,
  manifestPaths,
  type BrainItemKind,
} from "@/lib/hermes/brain-release";
import { REVIEW_CYCLE_OPTIONS } from "@/lib/hermes/brain-freshness";
import styles from "./manage-workspace.module.css";
import { Panel, Pill, SectionHeader, Stack } from "@/components/ui";

export type ReleaseView = {
  id: string;
  version: number;
  title: string;
  status: string;
};

export type ReleaseEvaluationView = {
  /** 'skipped' (suite_version 'skip'), 'passed', or 'failed'. */
  status: "skipped" | "passed" | "failed";
  reason?: string;
};

export type ApprovedCandidateView = {
  id: string;
  title: string;
  summary: string;
};

function statusChip(release: ReleaseView): { label: string; applying?: boolean } {
  switch (release.status) {
    case "draft":
      return { label: "Draft — not visible to Saad" };
    case "approved":
      return { label: "Applying…", applying: true };
    case "active":
      return { label: "Live" };
    case "failed":
      return { label: "Needs attention" };
    case "retired":
      return { label: `v${release.version} · retired` };
    default:
      return { label: release.status.replaceAll("_", " ") };
  }
}

export function BrainReleasePanel({
  releases,
  approvedCandidates,
  isOperator,
  evaluations = {},
}: {
  releases: ReleaseView[];
  approvedCandidates: ApprovedCandidateView[];
  isOperator: boolean;
  /** Latest shadow-evaluation outcome per release id (freshness/eval chips). */
  evaluations?: Record<string, ReleaseEvaluationView>;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [notes, setNotes] = useState("");
  const [selected, setSelected] = useState<Record<string, BrainItemKind>>({});
  // Freshness lifecycle: per-item review cycle in days; null = evergreen
  // ("No review needed"); absent = the 90-day default.
  const [cycles, setCycles] = useState<Record<string, number | null>>({});
  const [pending, setPending] = useState<"compose" | string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Shadow-evaluation interstitial (skip-first gate) for draft activations.
  const [evalRelease, setEvalRelease] = useState<ReleaseView | null>(null);
  const [skipReason, setSkipReason] = useState("");

  const applying = releases.some((release) => release.status === "approved");

  // The worker lands a release in seconds; poll while one is in flight so the
  // chip flips Applying… -> Live without a manual reload.
  // The hook never stops ticking, so the callback is the gate: nothing
  // refreshes (idle tick or tab-focus) unless a release is applying.
  useAdaptivePoll(
    () => { if (applying) router.refresh(); },
    { activeMs: 5000, idleMs: 30_000, active: applying },
  );

  const nextVersion = releases.reduce((max, release) => Math.max(max, release.version), 0) + 1;
  const chosen = useMemo(
    () => approvedCandidates.filter((candidate) => selected[candidate.id]),
    [approvedCandidates, selected],
  );
  const previewPaths = useMemo(
    () =>
      manifestPaths(
        nextVersion,
        chosen.map((candidate) => ({ kind: selected[candidate.id], title: candidate.title })),
      ),
    [chosen, nextVersion, selected],
  );

  async function compose() {
    if (pending || chosen.length === 0 || !title.trim()) return;
    setPending("compose");
    setError(null);
    try {
      const response = await fetch("/api/company-brain/releases", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: title.trim(),
          releaseNotes: notes.trim(),
          candidateIds: chosen.map((candidate) => candidate.id),
          itemKinds: selected,
          reviewCycles: cycles,
        }),
      });
      const payload = (await response.json().catch(() => null)) as { error?: string } | null;
      if (!response.ok) {
        setError(payload?.error ?? "The release could not be composed.");
        setPending(null);
        return;
      }
      setPending(null);
      setOpen(false);
      setTitle("");
      setNotes("");
      setSelected({});
      setCycles({});
      router.refresh();
    } catch {
      setError("The release could not be composed.");
      setPending(null);
    }
  }

  async function activate(release: ReleaseView) {
    if (pending) return;
    setPending(release.id);
    setError(null);
    try {
      const response = await fetch(`/api/company-brain/releases/${release.id}/activate`, {
        method: "POST",
      });
      const payload = (await response.json().catch(() => null)) as { error?: string } | null;
      if (!response.ok) {
        setError(payload?.error ?? "The release could not be activated.");
      }
      setPending(null);
      router.refresh();
    } catch {
      setError("The release could not be activated.");
      setPending(null);
    }
  }

  async function skipEvaluationAndActivate(release: ReleaseView) {
    if (pending || skipReason.trim().length === 0) return;
    setPending(release.id);
    setError(null);
    try {
      const response = await fetch(`/api/company-brain/releases/${release.id}/evaluation`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "skip", reason: skipReason.trim() }),
      });
      const payload = (await response.json().catch(() => null)) as { error?: string } | null;
      if (!response.ok) {
        setError(payload?.error ?? "The skip could not be recorded.");
        setPending(null);
        return;
      }
      setPending(null);
      setEvalRelease(null);
      setSkipReason("");
      await activate(release);
    } catch {
      setError("The skip could not be recorded.");
      setPending(null);
    }
  }

  function requestActivation(release: ReleaseView) {
    // Skip-first shadow-eval gate: a DRAFT with no recorded evaluation stops
    // at the interstitial. Retry/rollback re-materialises already-evaluated
    // (or already-skipped) content, so it activates directly.
    if (release.status === "draft" && !evaluations[release.id]) {
      setEvalRelease(release);
      setSkipReason("");
      setError(null);
      return;
    }
    void activate(release);
  }

  function evalChip(release: ReleaseView) {
    const evaluation = evaluations[release.id];
    if (!evaluation) return null;
    const label =
      evaluation.status === "passed"
        ? "Eval passed"
        : evaluation.status === "failed"
          ? "Eval failed"
          : `Eval skipped${evaluation.reason ? `: ${evaluation.reason.slice(0, 40)}` : ""}`;
    return (
      <Pill tone={evaluation.status === "failed" ? "attention" : evaluation.status === "passed" ? "positive" : "neutral"} title={evaluation.reason || undefined}>
        <FlaskConical size={11} /> {label}
      </Pill>
    );
  }

  function actionFor(release: ReleaseView) {
    if (!isOperator || applying) return null;
    const label =
      release.status === "draft"
        ? "Activate"
        : release.status === "failed"
          ? "Retry"
          : release.status === "retired"
            ? "Roll back to this"
            : null;
    if (!label) return null;
    return (
      <button
        className="secondary-button"
        disabled={pending !== null}
        onClick={() => requestActivation(release)}
        type="button"
      >
        {pending === release.id ? (
          <LoaderCircle className="spin" size={14} />
        ) : release.status === "retired" ? (
          <RotateCcw size={14} />
        ) : (
          <Rocket size={14} />
        )}
        {" "}{label}
      </button>
    );
  }

  return (
    <Panel>
      <Stack>
      <SectionHeader
        title="Company Brain releases"
        hint="Versioned and reversible"
        actions={<BookOpenCheck size={17} className="faint" aria-hidden="true" />}
        style={{ margin: 0 }}
      />

      <div className="list">
        {releases.map((release) => {
          const chip = statusChip(release);
          return (
            <div className={`list-row ${styles.releaseRow}`} key={release.id}>
              <div className="list-icon">v{release.version}</div>
              <div className="list-main">
                <div className="list-title">{release.title}</div>
                <div className="list-subtitle">Immutable content manifest</div>
              </div>
              <div className={styles.releaseActions}>
                <Pill tone={release.status === "active" ? "positive" : release.status === "failed" ? "attention" : release.status === "approved" ? "info" : "neutral"} dot={release.status === "active"}>
                  {chip.applying ? <LoaderCircle className="spin" size={12} /> : null} {chip.label}
                </Pill>
                {evalChip(release)}
                {actionFor(release)}
              </div>
            </div>
          );
        })}
        {releases.length === 0 ? <p className="empty-learning">No releases yet.</p> : null}
      </div>

      {error ? <p className="learning-error" style={{ margin: 0 }}>{error}</p> : null}

      {evalRelease ? (
        <Dialog.Root open onOpenChange={(next) => { if (!next) setEvalRelease(null); }}>
          <Dialog.Portal>
            <Dialog.Overlay className="dialog-overlay" />
            <Dialog.Content className={`dialog-content learning-dialog ${styles.reviewDrawer}`}>
              <Dialog.Title className="dialog-title">
                Shadow evaluation — v{evalRelease.version}
              </Dialog.Title>
              <Dialog.Description className="dialog-description">
                A shadow evaluation compares this release against the live Brain before anyone
                sees it. The evaluation suite is not built yet — skipping is fine at pilot
                scale, but the skip is recorded with your reason.
              </Dialog.Description>
              <div className="learning-form" style={{ marginTop: "14px" }}>
                <label>
                  <span>Why are you activating without an evaluation?</span>
                  <input
                    maxLength={240}
                    onChange={(event) => setSkipReason(event.target.value)}
                    placeholder="e.g. Two small policy items, reviewed by hand"
                    value={skipReason}
                  />
                </label>
              </div>
              <div className="dialog-actions">
                <Dialog.Close asChild>
                  <button className="ghost-button" type="button">Cancel</button>
                </Dialog.Close>
                <button
                  className="secondary-button"
                  disabled
                  title="Suite v1 is not available yet"
                  type="button"
                >
                  <FlaskConical size={14} /> Run evaluation
                </button>
                <button
                  className="primary-button"
                  disabled={pending !== null || skipReason.trim().length === 0}
                  onClick={() => void skipEvaluationAndActivate(evalRelease)}
                  type="button"
                >
                  {pending === evalRelease.id ? (
                    <LoaderCircle className="spin" size={14} />
                  ) : (
                    <Rocket size={14} />
                  )}
                  {" "}Skip evaluation & activate
                </button>
              </div>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      ) : null}

      {isOperator ? (
        <Dialog.Root open={open} onOpenChange={setOpen}>
          <div>
            <Dialog.Trigger asChild>
              <button
                className="primary-button"
                disabled={approvedCandidates.length === 0}
                title={
                  approvedCandidates.length === 0
                    ? "Approve at least one candidate first"
                    : undefined
                }
                type="button"
              >
                <PackagePlus size={15} /> Compose release
              </button>
            </Dialog.Trigger>
          </div>

          <Dialog.Portal>
            <Dialog.Overlay className="dialog-overlay" />
            <Dialog.Content className={`dialog-content learning-dialog ${styles.reviewDrawer}`} style={{ maxWidth: "760px" }}>
              <Dialog.Title className="dialog-title">Compose release v{nextVersion}</Dialog.Title>
              <Dialog.Description className="dialog-description">
                Pick approved learnings, choose how each one should be used, then activate to ship
                it into Ask Stack.
              </Dialog.Description>

              <div className="learning-form" style={{ marginTop: "14px" }}>
                <label><span>Release title</span><input
                  maxLength={160}
                  onChange={(event) => setTitle(event.target.value)}
                  placeholder="Release title (e.g. Refund policy + corridor runbook)"
                  value={title}
                /></label>
                <label><span>Release notes <span className="faint">(optional)</span></span><textarea
                  maxLength={4000}
                  onChange={(event) => setNotes(event.target.value)}
                  placeholder="Release notes (optional)"
                  rows={2}
                  value={notes}
                /></label>
              </div>

              <div className={styles.releaseFormGrid}>
                <div style={{ display: "grid", gap: "8px", alignContent: "start" }}>
                  <div className="small faint">Approved candidates</div>
                  {approvedCandidates.map((candidate) => {
                    const kind = selected[candidate.id];
                    return (
                      <div key={candidate.id} className={styles.candidateRow}>
                        <label>
                          <input
                            checked={Boolean(kind)}
                            onChange={(event) =>
                              setSelected((current) => {
                                const next = { ...current };
                                if (event.target.checked) next[candidate.id] = "knowledge";
                                else delete next[candidate.id];
                                return next;
                              })
                            }
                            type="checkbox"
                          />
                          <span>
                            <strong>{candidate.title}</strong>
                            <small>{candidate.summary}</small>
                          </span>
                        </label>
                        {kind ? (
                          <div className={styles.candidateOptions}>
                            <select
                              aria-label={`Knowledge type for ${candidate.title}`}
                              onChange={(event) =>
                                setSelected((current) => ({
                                  ...current,
                                  [candidate.id]: event.target.value as BrainItemKind,
                                }))
                              }
                              style={{ justifySelf: "start" }}
                              value={kind}
                            >
                              {ITEM_KINDS.map((option) => (
                                <option key={option} value={option}>
                                  {option} — {ITEM_KIND_COPY[option]}
                                </option>
                              ))}
                            </select>
                            <select
                              aria-label={`Review cycle for ${candidate.title}`}
                              onChange={(event) =>
                                setCycles((current) => ({
                                  ...current,
                                  [candidate.id]:
                                    event.target.value === "evergreen"
                                      ? null
                                      : Number(event.target.value),
                                }))
                              }
                              value={
                                cycles[candidate.id] === null
                                  ? "evergreen"
                                  : String(cycles[candidate.id] ?? 90)
                              }
                            >
                              {REVIEW_CYCLE_OPTIONS.map((days) => (
                                <option key={days} value={days}>
                                  Review in {days} days
                                </option>
                              ))}
                              <option value="evergreen">No review needed</option>
                            </select>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>

                <div style={{ display: "grid", gap: "8px", alignContent: "start" }}>
                  <div className="small faint">Manifest preview</div>
                  <pre className={styles.manifestPre}>
                    {chosen.length === 0
                      ? "Nothing selected yet."
                      : chosen
                          .map((candidate, index) => `${selected[candidate.id]}\n  ${previewPaths[index]}`)
                          .join("\n")}
                  </pre>
                </div>
              </div>

              {error ? <p className="learning-error" style={{ marginTop: "10px" }}>{error}</p> : null}
              <div className="dialog-actions">
                <Dialog.Close asChild>
                  <button className="ghost-button" type="button">Cancel</button>
                </Dialog.Close>
                <button
                  className="primary-button"
                  disabled={pending !== null || chosen.length === 0 || !title.trim()}
                  onClick={compose}
                  type="button"
                >
                  {pending === "compose" ? <LoaderCircle className="spin" size={15} /> : <PackagePlus size={15} />}
                  {" "}Create draft ({chosen.length})
                </button>
              </div>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      ) : null}
      </Stack>
    </Panel>
  );
}
