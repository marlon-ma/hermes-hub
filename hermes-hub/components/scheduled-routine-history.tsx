"use client";

import { FileText, LoaderCircle, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ChatMarkdown } from "@/components/chat-markdown";
import { EmptyState, Note, Pill } from "@/components/ui";
import { routineOutputContent } from "@/lib/hermes/routine-output-content";
import type { RoutineOutputHistory, RoutineOutputRun, ScheduledRoutine } from "@/lib/hermes/routine-types";
import styles from "./routines-workspace.module.css";

function runLabel(run: RoutineOutputRun) {
  if (run.at) return new Date(run.at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
  return `${run.localTime ?? run.id.replace(/\.md$/, "").replace("_", " ")} · scheduler time`;
}
/** Key this component by runtime + installation + scheduler ID; request state never crosses sources. */
export function ScheduledRoutineHistory({ routine, runtimeId, installationId, onInteraction }: { routine: ScheduledRoutine; runtimeId: string; installationId?: string | null; onInteraction?: () => void }) {
  const [history, setHistory] = useState<RoutineOutputHistory | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const load = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true); setError(null);
    const params = new URLSearchParams({ runtimeId, ...(installationId ? { installationId } : {}), routineId: routine.id, ...(runId ? { runId } : {}) });
    try {
      const response = await fetch(`/api/tasks/routines/history?${params}`, { cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]) });
      const body = await response.json() as RoutineOutputHistory & { error?: string };
      if (!response.ok || body.routineId !== routine.id || (body.installationId ?? null) !== (installationId ?? null) || !Array.isArray(body.runs) || (runId && body.selectedRun?.id !== runId)) throw new Error(body.error || "Scheduled output could not be loaded.");
      if (!controller.signal.aborted && request.current === controller) setHistory(body);
    } catch (failure) {
      if (!controller.signal.aborted && request.current === controller) setError(failure instanceof Error && failure.name !== "TimeoutError" ? failure.message : "Loading the saved output timed out. Please retry.");
    } finally { if (!controller.signal.aborted && request.current === controller) setLoading(false); }
  }, [runtimeId, installationId, routine.id, runId]);
  useEffect(() => {
    const kickoff = window.setTimeout(() => void load(), 0);
    return () => { window.clearTimeout(kickoff); request.current?.abort(); };
  }, [load]);
  const selected = history?.selectedRun;
  const content = selected ? routineOutputContent(selected.body, selected.truncated) : null;
  const stateTone = content?.kind === "failed" ? "attention" : content?.kind === "response" ? "positive" : "neutral";
  return <div className={`ui-split ${styles.runLayout}`} aria-busy={loading}>
    <div className={`ui-split-list ${styles.runList}`} role="group" aria-label="Choose a scheduled execution">
      {history?.runs.map((run, index) => { const active = (runId ?? selected?.id) === run.id; return <button key={run.id} type="button" className="ui-tile" data-size="sm" data-selected={active || undefined} aria-label={`View scheduled run ${index + 1} · ${runLabel(run)}`} aria-pressed={active} onClick={() => { onInteraction?.(); setRunId(run.id); }}><span className="ui-tile-leading"><FileText aria-hidden="true" /></span><span className="ui-tile-body"><strong className={styles.runWhen}>{runLabel(run)}</strong><small className={styles.runMeta}>Saved run{index === 0 ? <em>Latest</em> : null}</small></span></button>; })}
      {!history?.runs.length ? <p className={styles.noRuns}>{loading ? "Reading saved runs…" : error ? "History unavailable" : "No saved runs yet"}</p> : null}
    </div>
    <article className={`ui-split-detail ${styles.result} routine-result-preview`}>
      <header className={styles.resultHeader}><Pill className="routine-state" tone={stateTone} dot={stateTone !== "neutral"}>{content?.kind === "failed" ? "Failed run" : content?.kind === "response" ? "Saved output" : "Scheduled run record"}</Pill><button type="button" className={`ghost-button ${styles.refresh}`} disabled={loading} onClick={() => void load()}><RefreshCw size={13} className={loading ? "spin" : undefined} aria-hidden="true" />Refresh outputs</button></header>
      {loading ? <EmptyState tone="plain" className={styles.resultEmpty} role="status" icon={<LoaderCircle className="spin" />} title="Reading this schedule’s output…" /> : error ? <EmptyState tone="plain" className={styles.resultEmpty} title={<span role="alert">{error}</span>} actions={<><button className="secondary-button" type="button" onClick={() => void load()}>Retry output</button>{runId ? <button className="ghost-button" type="button" onClick={() => setRunId(null)}>Show latest run</button> : null}</>} /> : selected && content ? <>
        <div className={styles.resultBody}>{content.body ? <ChatMarkdown content={content.body} /> : <EmptyState tone="plain" className={styles.resultEmpty} icon={<FileText />} title={content.kind === "failed" ? "This saved run failed." : content.kind === "silent" ? "No new report this run." : "A separate report could not be identified."} description={content.kind === "failed" ? "Open the run record for details." : content.kind === "silent" ? "The scheduler saved a run record, but did not publish a written result." : "Open the saved run record to inspect its content."} />}</div>
        {selected.truncated ? <Note tone="attention" className={styles.notice}>This record reaches the display limit and may be incomplete. Showing up to 512 KiB.</Note> : null}
        {content.record ? <details className={styles.recordDetails}><summary>View full run record</summary><ChatMarkdown content={content.record} /></details> : null}
        <footer className={styles.resultFooter}><span>{history?.runs.length} saved run{history?.runs.length === 1 ? "" : "s"} · up to {history?.limit} retained</span></footer>
      </> : <EmptyState tone="plain" className={styles.resultEmpty} icon={<FileText />} title="No output has been collected for this schedule yet." description={routine.lastRunAt ? "Collection can lag a completed run by about a minute. Refresh to check again." : "The first saved result will appear after this schedule runs."} />}
    </article>
  </div>;
}
