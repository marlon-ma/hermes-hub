"use client";

import * as Dialog from "@radix-ui/react-dialog";
import {
  BookUp,
  Check,
  LoaderCircle,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  X,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useId, useState } from "react";
import { FieldStack, Inline, Note, Pill, TextAreaField, Tile, type PillTone } from "@/components/ui";
import styles from "./manage-workspace.module.css";

export type LearningReview = {
  fromStatus: string | null;
  toStatus: string;
  note: string | null;
  createdAt: string;
  byYou: boolean;
};

export type LearningCandidateView = {
  id: string;
  title: string;
  summary: string;
  status: string;
  sensitiveDataDetected: boolean;
  redactionReplacements: number;
  sanitizedContent: string;
  sourceWorkspaceMode: "company" | "personal";
  /** 'bootstrap' rows were machine-drafted by the corpus miner and carry an
   *  extra "verify accuracy" banner in the review console. */
  sourceChannel: "dialog" | "bootstrap";
  reviewNote: string | null;
  createdAt: string;
  submittedByYou: boolean;
};

const STATUS_LABEL: Record<string, string> = {
  submitted: "submitted",
  needs_changes: "needs changes",
  approved: "approved",
  rejected: "rejected",
  published: "published",
};

const STATUS_TONE: Record<string, PillTone> = {
  submitted: "info",
  needs_changes: "attention",
  approved: "positive",
  rejected: "neutral",
  published: "accent",
};

const HISTORY_VERB: Record<string, string> = {
  approved: "Approved",
  rejected: "Rejected",
  needs_changes: "Changes requested",
  published: "Published",
};

function statusLabel(status: string) {
  return STATUS_LABEL[status] ?? status.replaceAll("_", " ");
}

// Mirrors the relative-time convention used in the chat sidebar.
function relativeTime(iso: string): string {
  const diffMs = Date.now() - new Date(iso).getTime();
  const diffMinutes = Math.round(diffMs / 60_000);
  if (diffMinutes < 1) return "Just now";
  if (diffMinutes < 60) return `${diffMinutes}m ago`;
  const diffHours = Math.round(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.round(diffHours / 24);
  if (diffDays < 7) return `${diffDays}d ago`;
  return new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

export function LearningReviewDrawer({
  candidate,
  reviews,
  isOperator,
  index,
}: {
  candidate: LearningCandidateView;
  reviews: LearningReview[];
  isOperator: boolean;
  /** Stagger index for the row's entry animation. */
  index?: number;
}) {
  const router = useRouter();
  const noteId = useId();
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState(candidate.status);
  const [note, setNote] = useState("");
  const [redactionChecked, setRedactionChecked] = useState(false);
  const [pending, setPending] = useState<null | "approve" | "reject" | "request_changes">(null);
  const [error, setError] = useState<string | null>(null);

  const reviewable = status === "submitted" || status === "needs_changes";
  const canOperate = isOperator && reviewable;
  const approveBlocked = candidate.sensitiveDataDetected && !redactionChecked;
  const sourceLabel = candidate.sourceWorkspaceMode === "personal" ? "From My Saad" : "From Ask Stack";

  async function submitReview(action: "approve" | "reject" | "request_changes") {
    if (pending) return;
    if (action === "approve" && approveBlocked) return;
    if (action === "request_changes" && !note.trim()) {
      setError("Add a note describing the changes to request.");
      return;
    }
    setPending(action);
    setError(null);
    try {
      const response = await fetch(`/api/company-learning/candidates/${candidate.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, note: note.trim() || undefined }),
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => null)) as { error?: string } | null;
        setError(payload?.error ?? "Review could not be saved. Reload to see the current status.");
        setPending(null);
        return;
      }
      const next =
        action === "approve" ? "approved" : action === "reject" ? "rejected" : "needs_changes";
      setStatus(next); // optimistic chip; the refresh reconciles server truth
      setPending(null);
      setOpen(false);
      router.refresh();
    } catch {
      setError("Review could not be saved. Reload to see the current status.");
      setPending(null);
    }
  }

  const statusPill = <Pill tone={STATUS_TONE[status] ?? "neutral"}>{statusLabel(status)}</Pill>;

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Tile
        align="center"
        className="learning-review-row"
        clamp={2}
        description={candidate.summary}
        index={index}
        static
        title={candidate.title}
        trailing={
          <>
            {candidate.sourceChannel === "bootstrap" ? <Pill>Machine-drafted</Pill> : null}
            {candidate.sensitiveDataDetected ? <Pill tone="attention">Redacted</Pill> : null}
            {statusPill}
            <Dialog.Trigger asChild>
              <button className="secondary-button" type="button">
                {canOperate ? "Review" : "View"}
              </button>
            </Dialog.Trigger>
          </>
        }
      />

      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className={`dialog-content learning-dialog ${styles.reviewDrawer}`}>
          <Dialog.Title className="dialog-title">{candidate.title}</Dialog.Title>
          <Dialog.Description className="dialog-description">{candidate.summary}</Dialog.Description>

          <Inline className="learning-review-meta" gap="sm">
            <Pill>{sourceLabel}</Pill>
            {candidate.sourceChannel === "bootstrap" ? <Pill>Machine-drafted</Pill> : null}
            {statusPill}
            <span className="small">
              {candidate.submittedByYou ? "You" : "A teammate"} · {relativeTime(candidate.createdAt)}
            </span>
          </Inline>

          {candidate.sourceChannel === "bootstrap" ? (
            <Note className="learning-redaction" icon={<ShieldAlert aria-hidden="true" />} tone="attention">
              Drafted by the Company Brain from existing corpora. Verify accuracy before
              approving — mining can misread threads.
            </Note>
          ) : null}

          <pre className="learning-source">{candidate.sanitizedContent}</pre>

          {candidate.sensitiveDataDetected ? (
            <Note className="learning-redaction" icon={<ShieldAlert aria-hidden="true" />} tone="accent">
              Automatic redaction replaced {candidate.redactionReplacements} item
              {candidate.redactionReplacements === 1 ? "" : "s"} in this text. Look for
              {" "}[REDACTED] markers before approving.
              {canOperate ? (
                <label className="learning-confirm">
                  <input
                    checked={redactionChecked}
                    onChange={(event) => setRedactionChecked(event.target.checked)}
                    type="checkbox"
                  />
                  <ShieldCheck aria-hidden="true" size={16} /> I checked the redacted content
                </label>
              ) : null}
            </Note>
          ) : null}

          {reviews.length ? (
            <div className="learning-history">
              <div className="learning-history-title">Review history</div>
              {reviews.map((review, reviewIndex) => (
                <div className="learning-history-row" key={`${review.createdAt}-${reviewIndex}`}>
                  <RotateCcw aria-hidden="true" size={14} />
                  <span>
                    <strong>{HISTORY_VERB[review.toStatus] ?? statusLabel(review.toStatus)}</strong> by
                    {" "}{review.byYou ? "you" : "Stack"} · {relativeTime(review.createdAt)}
                    {review.note ? <> — {review.note}</> : null}
                  </span>
                </div>
              ))}
            </div>
          ) : null}

          {canOperate ? (
            <>
              <FieldStack
                className="learning-note-field"
                error={error}
                htmlFor={noteId}
                label="Note to the submitter (required to request changes)"
              >
                <TextAreaField
                  id={noteId}
                  maxLength={2000}
                  onChange={(event) => setNote(event.target.value)}
                  placeholder="What should the submitter change?"
                  rows={3}
                  value={note}
                />
              </FieldStack>
              <div className="dialog-actions">
                <button
                  className="ghost-button"
                  disabled={pending !== null}
                  onClick={() => submitReview("reject")}
                  style={{ color: "var(--attention)", marginRight: "auto" }}
                  type="button"
                >
                  {pending === "reject" ? <LoaderCircle className="spin" size={15} /> : <X size={15} />} Reject
                </button>
                <button
                  className="secondary-button"
                  disabled={pending !== null || !note.trim()}
                  onClick={() => submitReview("request_changes")}
                  type="button"
                >
                  {pending === "request_changes" ? <LoaderCircle className="spin" size={15} /> : <RotateCcw size={15} />} Request changes
                </button>
                <button
                  className="primary-button"
                  disabled={pending !== null || approveBlocked}
                  onClick={() => submitReview("approve")}
                  type="button"
                >
                  {pending === "approve" ? <LoaderCircle className="spin" size={15} /> : <Check size={15} />} Approve
                </button>
              </div>
            </>
          ) : (
            <>
              {candidate.reviewNote && !reviews.length ? (
                <Note className="learning-redaction" icon={<BookUp aria-hidden="true" />}>{candidate.reviewNote}</Note>
              ) : null}
              <div className="dialog-actions">
                <Dialog.Close asChild>
                  <button className="ghost-button" type="button">Close</button>
                </Dialog.Close>
              </div>
            </>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
