"use client";

import { CalendarClock, CircleAlert, RotateCcw } from "lucide-react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { useState, useTransition } from "react";
import { ChatMarkdown } from "@/components/chat-markdown";
import { EmptyState, Pill, SectionHeader, TileList } from "@/components/ui";
import type { ScheduledOutput } from "@/lib/hermes/cron-outbox";

export function ScheduledResults(props: { agentName: string; agentId?: string; output: ScheduledOutput | ScheduledOutput[] | null; failure?: string | null }) {
  if (Array.isArray(props.output) && props.output.length > 0) return <div className="scheduled-results-sources">{props.output.map((output) => <ScheduledResultSource key={`${output.runtimeId}:${output.profile}:${output.jobId}`} {...props} output={output} failure={props.failure ?? output.error} />)}</div>;
  return <ScheduledResultSource {...props} output={Array.isArray(props.output) ? null : props.output} />;
}

function ScheduledResultSource({
  agentName,
  agentId,
  output,
  failure = null,
}: {
  agentName: string;
  agentId?: string;
  output: ScheduledOutput | null;
  /** Set when the outbox could not be read at all — distinct from "no runs yet". */
  failure?: string | null;
}) {
  const router = useRouter();
  const runs = output?.runs ?? [];
  const [openAt, setOpenAt] = useState<string | null | undefined>(undefined);
  const selectedAt = openAt === undefined ? runs[0]?.id : openAt;
  const [refreshing, startTransition] = useTransition();
  const refresh = () => startTransition(() => router.refresh());

  if (failure) {
    return (
      <EmptyState
        className="scheduled-results-empty"
        tone="raised"
        role="alert"
        icon={<CircleAlert />}
        title={`${output?.jobName ? `${output.jobName}: ` : ""}${failure}`}
        description={<>{agentName}&apos;s saved output could not be read. Try again to reload it.</>}
        actions={(
          <button className="secondary-button" disabled={refreshing} onClick={refresh} type="button">
            <RotateCcw size={14} /> {refreshing ? "Refreshing…" : "Try again"}
          </button>
        )}
      />
    );
  }

  if (!output || runs.length === 0) {
    return (
      <EmptyState
        className="scheduled-results-empty"
        tone="raised"
        icon={<CalendarClock />}
        title={output ? "No saved output yet" : "No linked routine"}
        description={<>{output ? "This linked routine has no saved output available yet." : "No verified routine source is linked to this Agent yet."}</>}
        actions={(
          <>
            {agentId ? <Link className="secondary-button" href={`/agents/${agentId}`}>Open chat</Link> : null}
            <button className="ghost-button" disabled={refreshing} onClick={refresh} type="button"><RotateCcw size={14} /> {refreshing ? "Refreshing…" : "Refresh results"}</button>
          </>
        )}
      />
    );
  }

  return (
    <section className="scheduled-results">
      {/* The job name is the section's title, the run count its count, and
          refresh is the one action on that row — nothing floats on its own. */}
      <SectionHeader
        className="scheduled-results-head"
        title={output.jobName ?? "Scheduled runs"}
        count={runs.length}
        actions={<button className="ghost-button" disabled={refreshing} onClick={refresh} type="button"><RotateCcw size={14} aria-hidden="true" /> {refreshing ? "Refreshing…" : "Refresh results"}</button>}
      />
      <p className="small muted">Executor: {output.profile}{output.skill ? ` · Skill: ${output.skill}` : ""}. Routine: {output.jobId}. Saved output artifacts · Execution status unknown.</p>
      <TileList gap="lg" className="scheduled-run-list">
        {runs.map((run, index) => {
          const open = selectedAt === run.id;
          return (
            <article className="scheduled-run ui-panel ui-rise" data-pad="none" data-open={open || undefined} key={run.id} style={{ "--i": Math.min(index, 8) } as React.CSSProperties}>
              <button
                aria-expanded={open}
                className="scheduled-run-header ui-tile"
                onClick={() => setOpenAt(open ? null : run.id)}
                type="button"
              >
                <span className="ui-tile-leading" data-tone={open ? "accent" : undefined}><CalendarClock aria-hidden="true" /></span>
                <span className="ui-tile-body"><span className="ui-tile-title scheduled-run-time">{run.localTime ? `${run.localTime} (runtime local time)` : run.at ?? "Time unavailable"}</span></span>
                <span className="ui-tile-trailing"><Pill tone={open ? "accent" : "neutral"}>{open ? "Hide" : "Show"}</Pill></span>
              </button>
              {open ? (
                <div className="scheduled-run-body">
                  {run.kind === "failed" ? <p role="alert">The saved scheduler record reports a failure.</p>
                    : run.kind === "silent" ? <p className="small muted">No new report.</p>
                    : run.body.trim() ? <ChatMarkdown content={run.body} />
                    : <p className="small muted">The saved record contains no readable report.</p>}
                  {run.truncated ? <p className="small muted">The saved output exceeds the display limit.</p> : null}
                </div>
              ) : null}
            </article>
          );
        })}
      </TileList>
    </section>
  );
}
