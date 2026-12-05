"use client";

import { CircleAlert, LoaderCircle, Play, RefreshCw, ShieldCheck, ShieldOff, Square } from "lucide-react";
import { useCallback, useMemo, useRef, useState } from "react";
import { useAdaptivePoll } from "@/components/use-adaptive-poll";
import { Note, Pill } from "@/components/ui";
import { JobHuntPipeline } from "@/components/job-hunt/pipeline-board";
import { JobHuntApplicationDrawer } from "@/components/job-hunt/application-drawer";
import { JobHuntSetup } from "@/components/job-hunt/setup-panel";
import { JobHuntRunLog } from "@/components/job-hunt/run-log";
import type {
  JobHuntApplication,
  JobHuntData,
  JobHuntProfile,
  JobHuntSource,
} from "@/lib/hermes/job-hunt-types";

type View = "pipeline" | "setup" | "runs";

const VIEWS: Array<{ key: View; label: string }> = [
  { key: "pipeline", label: "Pipeline" },
  { key: "setup", label: "Setup" },
  { key: "runs", label: "Runs" },
];

/**
 * The Job Hunt control surface. Three views over one payload: the board of
 * applications, the configuration that governs what the pipeline may do, and
 * the run history.
 *
 * State lives here and is refetched whole. The pipeline is not interactive in
 * the usual sense — a person does not drag a card from "Applied" back to
 * "Ready", because the card reflects something that already happened — so
 * there is no optimistic layer to keep in sync.
 */
export function JobHuntWorkspace({ initialData }: { initialData: JobHuntData }) {
  const [data, setData] = useState(initialData);
  const [view, setView] = useState<View>(initialData.profile ? "pipeline" : "setup");
  const [openId, setOpenId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const refreshingRef = useRef(false);
  const revision = useRef(0);

  const activeRun = useMemo(
    () => data.runs.find((run) => run.status === "queued" || run.status === "running") ?? null,
    [data.runs],
  );

  const refresh = useCallback(async () => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    const startedAt = revision.current;
    try {
      const response = await fetch("/api/personal/job-hunt", { cache: "no-store" });
      if (!response.ok) throw new Error("Job Hunt could not refresh. Showing the last available results.");
      const next = await response.json() as JobHuntData;
      if (!next.available) throw new Error(next.message ?? "Job Hunt is temporarily unavailable.");
      if (startedAt === revision.current) setData(next);
      setRefreshError(null);
    } catch (failure) {
      setRefreshError(failure instanceof Error ? failure.message : "Job Hunt could not refresh.");
    } finally { refreshingRef.current = false; setRefreshing(false); }
  }, []);

  // A run walks through six stages in minutes, so watch it closely while one is
  // in flight and leave the board alone the rest of the day.
  useAdaptivePoll(refresh, { activeMs: 6_000, idleMs: 120_000, active: Boolean(activeRun) });

  const startRun = useCallback(async (dryRun: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/personal/job-hunt/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dryRun }),
      });
      const payload = (await response.json()) as { error?: string };
      if (!response.ok) setError(payload.error ?? "The run could not be queued.");
      await refresh();
    } catch {
      setError("The run could not be queued.");
    } finally {
      setBusy(false);
    }
  }, [refresh]);

  const cancelRun = useCallback(async (runId: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/personal/job-hunt/runs/${encodeURIComponent(runId)}`, { method: "DELETE" });
      const payload = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "The run could not be stopped. Try again.");
      await refresh();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The run could not be stopped. Try again.");
    } finally {
      setBusy(false);
    }
  }, [busy, refresh]);

  const onProfileSaved = useCallback((profile: JobHuntProfile) => {
    revision.current += 1;
    setData((current) => ({ ...current, profile }));
  }, []);

  const onSourcesChanged = useCallback((sources: JobHuntSource[]) => {
    revision.current += 1;
    setData((current) => ({ ...current, sources }));
  }, []);

  const onApplicationChanged = useCallback((application: JobHuntApplication) => {
    revision.current += 1;
    setData((current) => ({
      ...current,
      applications: current.applications.map((entry) =>
        entry.id === application.id ? application : entry),
    }));
  }, []);

  const open = data.applications.find((application) => application.id === openId) ?? null;
  const profile = data.profile;

  if (!data.available) {
    return (
      <Note tone="attention" className="job-hunt-unavailable" icon={<CircleAlert aria-hidden="true" />}>
        <p>{refreshError ?? data.message ?? "Job Hunt is not available right now."}</p>
        <button className="secondary-button" type="button" disabled={refreshing} onClick={() => void refresh()}>{refreshing ? "Retrying…" : "Retry"}</button>
      </Note>
    );
  }

  return (
    <div className="job-hunt">
      <div className="job-hunt-bar">
        <div className="workspace-tabs job-hunt-tabs" role="tablist" aria-label="Job Hunt views">
          {VIEWS.map((entry) => (
            <button
              key={entry.key}
              type="button"
              role="tab"
              id={`job-hunt-tab-${entry.key}`}
              aria-controls={`job-hunt-panel-${entry.key}`}
              tabIndex={view === entry.key ? 0 : -1}
              aria-selected={view === entry.key}
              onKeyDown={(event) => {
                const index = VIEWS.findIndex((item) => item.key === view);
                const next = event.key === "ArrowRight" ? (index + 1) % VIEWS.length
                  : event.key === "ArrowLeft" ? (index - 1 + VIEWS.length) % VIEWS.length
                    : event.key === "Home" ? 0 : event.key === "End" ? VIEWS.length - 1 : null;
                if (next === null) return;
                event.preventDefault();
                setView(VIEWS[next].key);
                document.getElementById(`job-hunt-tab-${VIEWS[next].key}`)?.focus();
              }}
              data-active={view === entry.key}
              onClick={() => setView(entry.key)}
            >
              {entry.label}
            </button>
          ))}
        </div>

        <div className="job-hunt-bar-right">
          <button className="soft-button" type="button" aria-label="Refresh Job Hunt" disabled={refreshing} onClick={() => void refresh()}><RefreshCw size={14} className={refreshing ? "spin" : undefined} /></button>
          <AutoApplyChip profile={profile} />
          {activeRun ? (
            <>
              <span className="job-hunt-run-live">
                <LoaderCircle className="spin" aria-hidden="true" size={14} />
                {activeRun.stage ? `Running · ${activeRun.stage}` : "Starting…"}
              </span>
              <button
                type="button"
                className="soft-button"
                disabled={busy}
                onClick={() => cancelRun(activeRun.id)}
              >
                <Square aria-hidden="true" size={14} /> Stop
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="soft-button"
                disabled={busy || !profile}
                onClick={() => startRun(true)}
                title="Discover, score, and tailor — but send nothing"
              >
                Dry run
              </button>
              <button
                type="button"
                className="primary-button"
                disabled={busy || !profile}
                onClick={() => startRun(false)}
              >
                <Play aria-hidden="true" size={14} /> Run now
              </button>
            </>
          )}
        </div>
      </div>

      {error ? <p className="inline-error" role="alert">{error}</p> : null}
      {refreshError ? <p className="inline-error" role="status">{refreshError} <button type="button" className="task-inline-link" disabled={refreshing} onClick={() => void refresh()}>Retry</button></p> : null}
      <div id={`job-hunt-panel-${view}`} role="tabpanel" aria-labelledby={`job-hunt-tab-${view}`}>

      {view === "pipeline" ? (
        <JobHuntPipeline
          applications={data.applications}
          hasProfile={Boolean(profile)}
          onOpen={setOpenId}
          onGoToSetup={() => setView("setup")}
        />
      ) : null}

      {view === "setup" ? (
        <JobHuntSetup
          profile={profile}
          sources={data.sources}
          onProfileSaved={onProfileSaved}
          onSourcesChanged={onSourcesChanged}
        />
      ) : null}

      {view === "runs" ? <JobHuntRunLog runs={data.runs} /> : null}
      </div>

      {open ? (
        <JobHuntApplicationDrawer
          application={open}
          baseResume={profile?.baseResumeMarkdown ?? null}
          events={data.events.filter((event) => event.applicationId === open.id)}
          onChanged={onApplicationChanged}
          onClose={() => setOpenId(null)}
        />
      ) : null}
    </div>
  );
}

/** The one piece of state worth showing on every view: whether the pipeline is
 *  allowed to send anything at all. */
function AutoApplyChip({ profile }: { profile: JobHuntProfile | null }) {
  if (!profile) return null;
  if (!profile.autoApply) {
    return (
      <Pill className="job-hunt-auto" data-on="false" size="lg">
        <ShieldOff aria-hidden="true" /> Sending off
      </Pill>
    );
  }
  return (
    <Pill className="job-hunt-auto" data-on="true" size="lg" tone="positive">
      <ShieldCheck aria-hidden="true" />
      Auto-applying · {profile.scoreThreshold}+ · {profile.dailyCap}/day
    </Pill>
  );
}
