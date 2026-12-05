"use client";

import { Boxes, CheckCircle2, CircleAlert, LayoutGrid, ListChecks, Lock, RefreshCw, Send, Server } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Note, Panel, Pill, SearchField, StatTiles, StatusDot, Tile, TileList } from "@/components/ui";
import { useAdaptivePoll } from "@/components/use-adaptive-poll";
import styles from "./system-status.module.css";

/** Health of a single signal. `neutral` means "no data to judge", not "unhealthy". */
export type HealthLevel = "ok" | "warn" | "down" | "neutral";

/** A card either resolved (`ok`) or its underlying query failed. Modelled per-card so
 *  one failing signal never blanks the page — the worker is exactly when this is needed. */
export type CardResult<T> = { ok: true; data: T } | { ok: false; error: string };

export type WorkerRow = { name: string; status: string; lastSeenAt: string | null };
export type RuntimeRow = {
  id: string;
  workspaceMode: string;
  status: string;
  deploymentMode: string;
  generation: number;
  lastSeenAt: string | null;
};
export type JobStatusCount = { status: string; count: number };
export type JobFailure = { code: string; count: number };
/** Shape mirrors PersonalSlackHealth in lib/hermes/personal-slack.ts (server-only module). */
export type SlackRelayStatus = {
  totalDeliveries: number;
  sentLast24h: number;
  failedLast24h: number;
  delayedPending: number;
  lastError: { code: string; at: string } | null;
  medianLatencySeconds: number | null;
  /** Set when MY_SAAD_SLACK_TEAM_ID is unset — the deployment accepts any workspace. */
  workspaceWarning: string | null;
};

export type SystemStatus = {
  generatedAt: string;
  worker: CardResult<{ rows: WorkerRow[]; newestSeenAt: string | null }>;
  runtimes: CardResult<{ rows: RuntimeRow[] }>;
  jobs: CardResult<{ windowHours: number; total: number; byStatus: JobStatusCount[]; failures: JobFailure[] }>;
  kanban: CardResult<{ latestSyncedAt: string | null; count: number }>;
  slack?: CardResult<SlackRelayStatus>;
};

const POLL_MS = 30_000;

function relativeTime(iso: string | null): string {
  if (!iso) return "never";
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "unknown";
  const deltaMs = Date.now() - then;
  const seconds = Math.round(deltaMs / 1000);
  if (seconds < 0) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/** How stale a heartbeat may be before it reads as degraded, then down. */
function freshness(iso: string | null, goodMs: number, warnMs: number): HealthLevel {
  if (!iso) return "neutral";
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "neutral";
  const age = Date.now() - then;
  if (age <= goodMs) return "ok";
  if (age <= warnMs) return "warn";
  return "down";
}

function worstLevel(levels: HealthLevel[]): HealthLevel {
  if (levels.includes("down")) return "down";
  if (levels.includes("warn")) return "warn";
  if (levels.includes("ok")) return "ok";
  return "neutral";
}

const LEVEL_LABEL: Record<HealthLevel, string> = {
  ok: "Healthy",
  warn: "Degraded",
  down: "Down",
  neutral: "No signal",
};

function workerLevel(status: SystemStatus["worker"]): HealthLevel {
  if (!status.ok) return "neutral";
  if (status.data.rows.length === 0) return "neutral";
  // Workers heartbeat frequently; two minutes fresh is healthy, ten minutes is a warning.
  return freshness(status.data.newestSeenAt, 2 * 60_000, 10 * 60_000);
}

function runtimesLevel(status: SystemStatus["runtimes"]): HealthLevel {
  if (!status.ok) return "neutral";
  if (status.data.rows.length === 0) return "neutral";
  if (status.data.rows.some((row) => row.status === "unhealthy")) return "down";
  const ready = status.data.rows.every((row) => row.status === "ready" || row.status === "stopped");
  return ready ? "ok" : "warn";
}

function jobsLevel(status: SystemStatus["jobs"]): HealthLevel {
  if (!status.ok) return "neutral";
  if (status.data.total === 0) return "neutral";
  return status.data.failures.length > 0 ? "warn" : "ok";
}

function kanbanLevel(status: SystemStatus["kanban"]): HealthLevel {
  if (!status.ok) return "neutral";
  if (status.data.count === 0) return "neutral";
  // A board that has not synced within an hour is stale; within four hours is a warning.
  return freshness(status.data.latestSyncedAt, 60 * 60_000, 4 * 60 * 60_000);
}

function slackLevel(status: CardResult<SlackRelayStatus> | undefined): HealthLevel {
  if (!status) return "neutral";
  if (!status.ok) return "neutral";
  // An unpinned workspace gate is a standing security warning even with no
  // traffic yet — surface it instead of reading as "no signal".
  if (status.data.workspaceWarning) {
    return status.data.totalDeliveries === 0 ? "warn" : worstLevel(["warn", slackTrafficLevel(status.data)]);
  }
  if (status.data.totalDeliveries === 0) return "neutral";
  return slackTrafficLevel(status.data);
}

function slackTrafficLevel(data: SlackRelayStatus): HealthLevel {
  // A pending reply older than 10 minutes means the worker is not draining —
  // the exact failure mode this card exists to make visible.
  if (data.delayedPending > 0) return "down";
  if (data.failedLast24h > 0) return "warn";
  return "ok";
}

const SLACK_ERROR_COPY: Record<string, string> = {
  channel_not_found: "DM channel missing — message My Saad once",
  ratelimited: "Slack rate limit",
  slack_delivery_failed: "temporary Slack error",
  slack_not_configured: "Slack app not configured on the worker",
};

const LEVEL_TONE: Record<HealthLevel, "positive" | "accent" | "attention" | "muted"> = {
  ok: "positive",
  warn: "accent",
  down: "attention",
  neutral: "muted",
};

/** Health as a dot. Healthy signals pulse — the board is live, and the pulse says so. */
function Dot({ level }: { level: HealthLevel }) {
  return <StatusDot className="system-dot" data-level={level} tone={LEVEL_TONE[level]} live={level === "ok"} />;
}

function LevelPill({ level, unavailable = false }: { level: HealthLevel; unavailable?: boolean }) {
  const tone = unavailable ? "attention" : LEVEL_TONE[level] === "muted" ? "neutral" : LEVEL_TONE[level];
  return <Pill className="system-card-level" tone={tone} dot>{unavailable ? "Unavailable" : LEVEL_LABEL[level]}</Pill>;
}

function CardShell({
  icon,
  title,
  level,
  children,
  unavailable = false,
}: {
  icon: React.ReactNode;
  title: string;
  level: HealthLevel;
  unavailable?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Panel as="article" pad="md" className="system-card" data-attention={unavailable || level === "warn" || level === "down"} data-level={unavailable ? "unavailable" : level}>
      <div className="system-card-head">
        <h2 className="system-card-title">
          <span className="system-card-icon">{icon}</span>
          {title}
        </h2>
        <LevelPill level={level} unavailable={unavailable} />
      </div>
      {children}
    </Panel>
  );
}

function CardError({ message }: { message: string }) {
  return <div className="inline-error" role="alert">{message}</div>;
}

function CardEmpty({ children }: { children: React.ReactNode }) {
  return <div className="system-empty ui-well" data-pad="md">{children}</div>;
}

/** One service / runtime / failure row. Keeps the `.system-row` hook the e2e suite filters on. */
function SignalRow({ level, title, description, trailing, mono = false }: { level: HealthLevel; title: React.ReactNode; description?: React.ReactNode; trailing?: React.ReactNode; mono?: boolean }) {
  return (
    <Tile
      static
      size="sm"
      className="system-row"
      leading={<Dot level={level} />}
      leadingTone="bare"
      title={mono ? <span className="system-mono">{title}</span> : title}
      description={description}
      trailing={trailing}
    />
  );
}

function runtimeRowLevel(status: string): HealthLevel {
  if (status === "unhealthy") return "down";
  if (status === "ready") return "ok";
  if (status === "stopped") return "neutral";
  return "warn";
}

type LoadState = { data: SystemStatus | null; error: string | null; loading: boolean };

export function SystemStatusBoard() {
  const [state, setState] = useState<LoadState>({ data: null, error: null, loading: true });

  const [signalFilter, setSignalFilter] = useState("all");
  const [runtimeSearch, setRuntimeSearch] = useState("");
  const inFlight = useRef<AbortSignal | null>(null);

  const load = useCallback(async (signal: AbortSignal) => {
    if (inFlight.current === signal || signal.aborted) return;
    inFlight.current = signal;
    setState((current) => ({ ...current, loading: true }));
    try {
      const response = await fetch("/api/system/status", { cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) });
      const payload = (await response.json()) as SystemStatus & { error?: string };
      if (!response.ok) throw new Error(payload.error || "System status is unavailable.");
      if (!signal.aborted) setState({ data: payload, error: null, loading: false });
    } catch (error) {
      if (signal.aborted) return;
      setState((current) => ({
        data: current.data,
        error: error instanceof Error ? error.message : "System status is unavailable.",
        loading: false,
      }));
    } finally { if (inFlight.current === signal) inFlight.current = null; }
  }, []);

  // One controller for the component's lifetime so an in-flight read is
  // abandoned on unmount instead of landing state on a gone component.
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    abortRef.current = controller;
    void load(controller.signal);
    return () => {
      controller.abort();
      abortRef.current = null;
    };
  }, [load]);

  // Steady cadence, paused while the tab is hidden and refreshed the moment it
  // becomes visible again.
  useAdaptivePoll(
    () => { const controller = abortRef.current; if (controller) void load(controller.signal); },
    { activeMs: POLL_MS, idleMs: POLL_MS, active: false },
  );

  const { data, error, loading } = state;
  const incomplete = data && [data.worker, data.runtimes, data.jobs, data.kanban, data.slack].some((signal) => signal && !signal.ok);

  const overall: HealthLevel = data
    ? worstLevel([
      workerLevel(data.worker),
      runtimesLevel(data.runtimes),
      jobsLevel(data.jobs),
      kanbanLevel(data.kanban),
      slackLevel(data.slack),
    ])
    : loading
      ? "neutral"
      : "down";

  const levels = data ? [workerLevel(data.worker), runtimesLevel(data.runtimes), jobsLevel(data.jobs), kanbanLevel(data.kanban), slackLevel(data.slack)] : [];
  const signals = data ? [data.worker, data.runtimes, data.jobs, data.kanban, data.slack] : [];
  const issues = levels.filter((level, index) => level === "warn" || level === "down" || signals[index]?.ok === false).length;
  const healthy = levels.filter((level) => level === "ok").length;
  const runtimeRows = data?.runtimes.ok ? data.runtimes.data.rows.filter((row) => `${row.workspaceMode} ${row.status} ${row.deploymentMode} ${row.id}`.toLowerCase().includes(runtimeSearch.trim().toLowerCase())) : [];

  return (
    <div className={`${styles.board} system-board`} data-filter={signalFilter}>
      <Panel as="section" pad="md" className="system-overview" aria-label="Health overview">
        <div className="system-board-status" aria-live="polite">
          <Dot level={overall} />
          <span>{error ? (data ? "Showing last known status" : "Unavailable") : data ? incomplete && (overall === "ok" || overall === "neutral") ? "Some signals unavailable" : LEVEL_LABEL[overall] : "Checking signals…"}</span>
          {data ? <span className="small faint">· updated {relativeTime(data.generatedAt)}</span> : null}
          <button type="button" className="soft-button" disabled={loading} onClick={() => { const controller = abortRef.current; if (controller) void load(controller.signal); }}>
            <RefreshCw size={13} className={loading ? "spin" : undefined} /> {loading ? "Refreshing…" : error ? "Retry" : "Refresh"}
          </button>
        </div>
        <div className="system-overview-copy">
          <span className="ui-eyebrow" data-tone="muted">Workspace pulse</span>
          <h2>{!data ? loading ? "Checking your workspace" : "We could not check your workspace" : error ? "Last known workspace health" : issues ? `${issues} signal${issues === 1 ? "" : "s"} to look at` : healthy ? "Reported services look healthy" : "Waiting for activity"}</h2>
          <p>{error ? "Refresh to get a current reading. Previous values remain visible below." : "A live view of the services behind your work."}</p>
        </div>
        <StatTiles
          className="system-overview-metrics"
          items={[
            { label: "Runtimes", value: data?.runtimes.ok ? data.runtimes.data.rows.length : "—" },
            { label: `Jobs · ${data?.jobs.ok ? data.jobs.data.windowHours : 24}h`, value: data?.jobs.ok ? data.jobs.data.total : "—" },
            { label: "Healthy signals", value: data ? healthy : "—", tone: data && healthy > 0 && issues === 0 ? "positive" : undefined, hint: data && issues ? `${issues} need${issues === 1 ? "s" : ""} a look` : undefined },
          ]}
        />
      </Panel>

      <div className="system-signal-toolbar">
        <div className="ui-segmented" role="group" aria-label="Filter health signals">
          <button type="button" aria-pressed={signalFilter === "all"} onClick={() => setSignalFilter("all")}>All signals{levels.length ? <small>{levels.length}</small> : null}</button>
          <button type="button" aria-pressed={signalFilter === "issues"} onClick={() => setSignalFilter("issues")}>Issues{data ? <small>{issues}</small> : null}</button>
        </div>
        <span>Auto-refresh · 30 sec</span>
      </div>
      {signalFilter === "issues" && data && !error && issues === 0 ? (
        <Note tone="positive" className="system-all-clear" icon={<CheckCircle2 aria-hidden="true" />}>
          <strong>No issues in the current signals</strong>
          <p>Switch to All signals to see healthy services and signals without data.</p>
        </Note>
      ) : null}

      {error ? (
        <Note tone="attention" className="system-board-error" role="alert" icon={<CircleAlert aria-hidden="true" />}>
          <strong>{data ? "The last check failed" : "Health check failed"}</strong>
          <p>{error}</p>
        </Note>
      ) : null}

      <div className="grid two system-grid">
        <CardShell icon={<Server size={16} />} title="Worker" level={data ? workerLevel(data.worker) : "neutral"} unavailable={data?.worker?.ok === false}>
          {!data ? (
            <CardEmpty>{loading ? "Loading heartbeat…" : "Signal unavailable. Retry to check again."}</CardEmpty>
          ) : !data.worker.ok ? (
            <CardError message={data.worker.error} />
          ) : data.worker.data.rows.length === 0 ? (
            <CardEmpty>No runtime workers have registered for this workspace.</CardEmpty>
          ) : (
            <TileList well>
              {data.worker.data.rows.map((row) => (
                <SignalRow key={row.name} level={freshness(row.lastSeenAt, 2 * 60_000, 10 * 60_000)} title={row.name} description={`Status ${row.status}`} trailing={relativeTime(row.lastSeenAt)} />
              ))}
            </TileList>
          )}
        </CardShell>

        <CardShell icon={<Boxes size={16} />} title="Runtimes" level={data ? runtimesLevel(data.runtimes) : "neutral"} unavailable={data?.runtimes?.ok === false}>
          {!data ? (
            <CardEmpty>{loading ? "Loading runtimes…" : "Signal unavailable. Retry to check again."}</CardEmpty>
          ) : !data.runtimes.ok ? (
            <CardError message={data.runtimes.error} />
          ) : data.runtimes.data.rows.length === 0 ? (
            <CardEmpty>No runtime instances are visible to you.</CardEmpty>
          ) : (
            <div className="system-runtimes">
              <SearchField size="sm" aria-label="Filter runtimes" placeholder="Find a runtime…" value={runtimeSearch} onChange={(event) => setRuntimeSearch(event.target.value)} />
              <div className="ui-well system-runtime-list">
                <TileList>
                  {runtimeRows.map((row) => (
                    <SignalRow
                      key={row.id}
                      level={runtimeRowLevel(row.status)}
                      title={`${row.workspaceMode} · gen ${row.generation}`}
                      description={<><span className="system-runtime-state" data-state={row.status}>{row.status}</span> · {row.deploymentMode}</>}
                      trailing={relativeTime(row.lastSeenAt)}
                    />
                  ))}
                </TileList>
                {!runtimeRows.length ? <CardEmpty>No runtimes match “{runtimeSearch}”.</CardEmpty> : null}
              </div>
            </div>
          )}
        </CardShell>

        <CardShell icon={<ListChecks size={16} />} title="Jobs" level={data ? jobsLevel(data.jobs) : "neutral"} unavailable={data?.jobs?.ok === false}>
          {!data ? (
            <CardEmpty>{loading ? "Loading jobs…" : "Signal unavailable. Retry to check again."}</CardEmpty>
          ) : !data.jobs.ok ? (
            <CardError message={data.jobs.error} />
          ) : data.jobs.data.total === 0 ? (
            <CardEmpty>No jobs on your runtimes in the last {data.jobs.data.windowHours} hours.</CardEmpty>
          ) : (
            <>
              <StatTiles
                className="system-stat-row"
                items={data.jobs.data.byStatus.map((entry) => ({
                  label: entry.status,
                  value: entry.count,
                  tone: entry.status === "failed" ? "attention" : entry.status === "completed" ? "positive" : undefined,
                }))}
              />
              {data.jobs.data.failures.length > 0 ? (
                <div className="system-failures">
                  <div className="small faint system-failures-label">Failure codes (last {data.jobs.data.windowHours}h)</div>
                  <TileList well>
                    {data.jobs.data.failures.map((failure) => (
                      <SignalRow key={failure.code} level="warn" mono title={failure.code} trailing={`×${failure.count}`} />
                    ))}
                  </TileList>
                </div>
              ) : null}
            </>
          )}
        </CardShell>

        <CardShell icon={<LayoutGrid size={16} />} title="Kanban sync" level={data ? kanbanLevel(data.kanban) : "neutral"} unavailable={data?.kanban?.ok === false}>
          {!data ? (
            <CardEmpty>{loading ? "Loading sync freshness…" : "Signal unavailable. Retry to check again."}</CardEmpty>
          ) : !data.kanban.ok ? (
            <CardError message={data.kanban.error} />
          ) : data.kanban.data.count === 0 ? (
            <CardEmpty>No tasks have synced to the board yet.</CardEmpty>
          ) : (
            <div className="system-kanban">
              <div className="system-kanban-headline">{relativeTime(data.kanban.data.latestSyncedAt)}</div>
              <div className="small faint">Last board update · {data.kanban.data.count} tasks on your runtimes</div>
            </div>
          )}
        </CardShell>

        <CardShell icon={<Send size={16} />} title="Slack relay" level={data ? slackLevel(data.slack) : "neutral"} unavailable={data?.slack?.ok === false}>
          {!data || !data.slack ? (
            <CardEmpty>{loading ? "Loading delivery history…" : "Slack delivery status is not available."}</CardEmpty>
          ) : !data.slack.ok ? (
            <CardError message={data.slack.error} />
          ) : (
            <div className="system-kanban">
              {data.slack.data.workspaceWarning ? (
                <Note tone="attention" className="system-slack-warning">{data.slack.data.workspaceWarning}</Note>
              ) : null}
              {data.slack.data.totalDeliveries === 0 ? (
                <div className="small faint">No Slack traffic yet — DM “My Saad” in Slack to start a thread.</div>
              ) : (
                <>
                  <div className="system-kanban-headline">
                    {data.slack.data.sentLast24h} delivered · {data.slack.data.failedLast24h} failed (24h)
                  </div>
                  <div className="small faint">
                    {data.slack.data.delayedPending > 0
                      ? "A reply is taking unusually long — the worker may be catching up."
                      : data.slack.data.lastError
                        ? `Last error: ${SLACK_ERROR_COPY[data.slack.data.lastError.code] ?? data.slack.data.lastError.code}`
                        : data.slack.data.medianLatencySeconds !== null
                          ? `Median reply latency ${Math.round(data.slack.data.medianLatencySeconds)}s`
                          : "Replies are flowing normally."}
                  </div>
                </>
              )}
            </div>
          )}
        </CardShell>
      </div>

      {/* RLS scopes runtimes, jobs, and sync to the caller's own runtimes; only
          the worker heartbeat is workspace-wide. Say so rather than letting the
          cards read as an org-wide 'all clear'. */}
      <footer className="system-footnote small faint">
        <Lock size={12} aria-hidden /> Health checks are read-only. Worker status is workspace-wide; runtimes, jobs, and sync freshness reflect your own runtimes.
      </footer>
    </div>
  );
}
