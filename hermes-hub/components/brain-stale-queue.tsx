"use client";

import { CalendarClock, Check, LoaderCircle, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { StaleQueueRow } from "@/lib/hermes/brain-freshness";
import { Panel, Pill, SectionHeader, Stack } from "@/components/ui";
import styles from "./manage-workspace.module.css";

/** "Getting stale" — items of the ACTIVE release whose review-by date is near
 *  or past. Operator-only; the page hides this entirely when every item is
 *  evergreen. [Still accurate] restarts the review cycle; [Retire] queues a
 *  new draft release without the item. */
export function BrainStaleQueue({
  releaseId,
  itemIdsByCandidate,
  rows,
}: {
  releaseId: string;
  /** release item id per candidate, for the item routes. */
  itemIdsByCandidate: Record<string, string>;
  rows: StaleQueueRow[];
}) {
  const router = useRouter();
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function act(row: StaleQueueRow, action: "confirm" | "retire") {
    const itemId = itemIdsByCandidate[row.candidateId];
    if (!itemId || pending) return;
    setPending(`${action}:${row.candidateId}`);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch(
        `/api/company-brain/releases/${releaseId}/items/${itemId}/${action}`,
        { method: action === "confirm" ? "PATCH" : "POST" },
      );
      const payload = (await response.json().catch(() => null)) as
        | { error?: string; release?: { version: number } }
        | null;
      if (!response.ok) {
        setError(payload?.error ?? "The action could not be completed.");
      } else if (action === "retire" && payload?.release) {
        setNotice(
          `Draft v${payload.release.version} queued without this item — activate it from Releases.`,
        );
      }
      router.refresh();
    } catch {
      setError("The action could not be completed.");
    } finally {
      setPending(null);
    }
  }

  return (
    <Panel className={styles.reviewList}>
      <Stack>
        <SectionHeader
          title="Getting stale"
          hint="Approved knowledge due for a re-check"
          actions={<CalendarClock size={17} className="faint" aria-hidden="true" />}
          style={{ margin: 0 }}
        />

        <div className="list">
          {rows.map((row) => (
            <div className="list-row" key={row.candidateId}>
              <div className="list-main">
                <div className="list-title">{row.title}</div>
                <div
                  className="list-subtitle"
                  style={row.pastDue ? { color: "var(--attention)" } : undefined}
                >
                  Review by {new Date(row.reviewBy).toLocaleDateString(undefined, {
                    day: "numeric",
                    month: "short",
                    year: "numeric",
                  })}
                  {row.pastDue ? " · past due" : ""}
                </div>
              </div>
              <Pill tone={row.pastDue ? "attention" : "neutral"}>{row.itemKind}</Pill>
              <button
                className="secondary-button"
                disabled={pending !== null}
                onClick={() => void act(row, "confirm")}
                type="button"
              >
                {pending === `confirm:${row.candidateId}` ? (
                  <LoaderCircle className="spin" size={14} />
                ) : (
                  <Check size={14} />
                )}
                {" "}Still accurate
              </button>
              <button
                className="ghost-button"
                disabled={pending !== null}
                onClick={() => void act(row, "retire")}
                style={{ color: "var(--attention)" }}
                type="button"
              >
                {pending === `retire:${row.candidateId}` ? (
                  <LoaderCircle className="spin" size={14} />
                ) : (
                  <Trash2 size={14} />
                )}
                {" "}Retire
              </button>
            </div>
          ))}
          {rows.length === 0 ? (
            <p className="empty-learning">
              Nothing is due for review. Approved knowledge stays trustworthy because it gets
              re-checked.
            </p>
          ) : null}
        </div>

        {notice ? <p className="small faint" style={{ margin: 0 }}>{notice}</p> : null}
        {error ? <p className="learning-error" style={{ margin: 0 }}>{error}</p> : null}
      </Stack>
    </Panel>
  );
}
