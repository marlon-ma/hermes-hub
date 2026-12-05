"use client";

import { ArrowUpRight, CalendarClock, Check, CircleAlert, Clock3, FileText, LoaderCircle, Pause, Pencil, Play, RefreshCw, Repeat2, Trash2 } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { ScheduledRoutineHistory } from "@/components/scheduled-routine-history";
import { ChatMarkdown } from "@/components/chat-markdown";
import { agentLabel, relative } from "@/components/task-board-shared";
import { EmptyState, Note, Panel, Pill, SelectField, TextField, TextAreaField, TileList, type PillTone } from "@/components/ui";
import { useAdaptivePoll } from "@/components/use-adaptive-poll";
import { runOutcome, type RoutineSeries, type RunOutcome } from "@/lib/hermes/board-sections";
import { humanizeCron } from "@/lib/hermes/cron-phrase";
import type { KanbanTask } from "@/lib/hermes/kanban-types";
import type { RoutineCatalog, RoutineRuntime, ScheduledRoutine } from "@/lib/hermes/routine-types";
import styles from "./routines-workspace.module.css";

function scopeKey(runtime: RoutineRuntime) { return `${runtime.runtimeId}:${runtime.profile ?? "default"}:${runtime.installationId ?? "default"}`; }
function sourceInput(runtime: RoutineRuntime) { return { runtimeId: runtime.runtimeId, ...(runtime.installationId ? { installationId: runtime.installationId } : {}) }; }
function matchesSource(routine: ScheduledRoutine, runtime: RoutineRuntime) { return (routine.profile ?? "default") === (runtime.profile ?? "default") && (routine.installationId ?? null) === (runtime.installationId ?? null); }

const outcomeLabel: Record<RunOutcome, string> = { ok: "Completed", failed: "Interrupted", live: "In progress", pending: "Queued" };
const outcomeTone: Record<RunOutcome, PillTone> = { ok: "positive", failed: "attention", live: "info", pending: "neutral" };
const outcomeLeading: Record<RunOutcome, "positive" | "attention" | "info" | undefined> = { ok: "positive", failed: "attention", live: "info", pending: undefined };
function dateLabel(value: string | null) {
  if (!value || !Number.isFinite(Date.parse(value))) return "Not reported";
  return new Date(value).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
}

/** One scheduled routine as a raised tile: identity on the left, timing in
 *  the meta row, the actions on the right. `.routine-state` stays the one
 *  status pill per card (the e2e suite reads it). */
function ScheduleCard({ routine, runtime, index, pending, error, onToggle, onRun, onRemove, onView, onSaveDescription }: {
  routine: ScheduledRoutine; runtime: RoutineRuntime; index: number; pending: boolean; error?: string;
  onToggle: (routine: ScheduledRoutine, runtime: RoutineRuntime) => void;
  onRun: (routine: ScheduledRoutine, runtime: RoutineRuntime) => void;
  onRemove: (routine: ScheduledRoutine, runtime: RoutineRuntime) => void;
  onView: () => void;
  onSaveDescription: (routine: ScheduledRoutine, runtime: RoutineRuntime, description: string) => Promise<string | null>;
}) {
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [editingDescription, setEditingDescription] = useState(false);
  const [descriptionDraft, setDescriptionDraft] = useState("");
  const [descriptionError, setDescriptionError] = useState<string | null>(null);
  const descriptionId = useId();
  const descriptionLength = [...descriptionDraft].length;
  const canEditDescription = runtime.canEditDescription && runtime.available;
  useEffect(() => { if (editingDescription) document.getElementById(descriptionId)?.focus(); }, [editingDescription, descriptionId]);
  function editDescription() {
    setDescriptionDraft(routine.description ?? "");
    setDescriptionError(null);
    setEditingDescription(true);
  }
  async function saveDescription() {
    if (pending || descriptionLength > 600) return;
    setDescriptionError(null);
    const failure = await onSaveDescription(routine, runtime, descriptionDraft);
    if (failure) setDescriptionError(failure);
    else setEditingDescription(false);
  }
  const phrase = routine.scheduleKind === "cron" ? humanizeCron(routine.scheduleDisplay) : null;
  const stateTone: PillTone = !runtime.available ? "neutral" : routine.enabled ? "positive" : "neutral";
  return <article className={`${styles.schedule} scheduled-routine ui-tile ui-rise`} data-raised="true" data-align="start" data-enabled={routine.enabled} style={{ "--i": Math.min(index, 8) } as React.CSSProperties}>
    <span className="ui-tile-leading" data-tone="accent"><CalendarClock aria-hidden="true" /></span>
    <div className="ui-tile-body">
      <div className={`ui-tile-title ${styles.scheduleTitle}`}><h3>{routine.name}</h3><Pill className="routine-state" tone={stateTone} dot={routine.enabled && runtime.available}>{!runtime.available ? "Last known" : routine.enabled ? "Enabled" : "Paused"}</Pill></div>
      {routine.description ? <p className={styles.descriptionPreview}>{routine.description}</p> : null}
      <p className={`ui-tile-description ${styles.scheduleCadence}`}><span>Executor: {runtime.agentName ?? "Default"}</span> · {phrase ? `${phrase} · scheduler time` : routine.scheduleKind === "interval" ? `Interval · ${routine.scheduleDisplay}` : routine.scheduleDisplay}</p>
      <dl className={`ui-tile-meta ${styles.scheduleTiming}`}>
        <div><dt>Next run</dt><dd>{routine.enabled ? dateLabel(routine.nextRunAt) : "Paused"}</dd></div>
        <div><dt>Latest outcome</dt><dd className={styles.latestOutcome}>{routine.lastRunOk === null ? "No outcome yet" : routine.lastRunOk ? <Pill tone="positive"><Check aria-hidden="true" /> Completed</Pill> : <Pill tone="attention"><CircleAlert aria-hidden="true" /> Failed</Pill>}{routine.lastRunAt ? <small>{dateLabel(routine.lastRunAt)}</small> : null}</dd></div>
      </dl>
      <details className={styles.scheduleDetails}><summary>Details <span aria-hidden="true">· {runtime.runtimeName}</span></summary>
        <div className={styles.descriptionSection}>
          {editingDescription && canEditDescription ? <form className={styles.descriptionForm} onSubmit={(event) => { event.preventDefault(); void saveDescription(); }}>
            <label className="ui-label" htmlFor={descriptionId}>Description</label>
            <TextAreaField id={descriptionId} aria-describedby={`${descriptionId}-help`} value={descriptionDraft} onChange={(event) => setDescriptionDraft(event.target.value)} disabled={pending} invalid={descriptionLength > 600} rows={3} />
            <p id={`${descriptionId}-help`} className={styles.descriptionHelp}>A short summary of this routine. <span>{descriptionLength}/600</span></p>
            {descriptionError ? <p className={styles.scheduleError} role="alert">{descriptionError}</p> : null}
            <div className={styles.descriptionActions}><button className={`secondary-button ${styles.scheduleAction}`} type="submit" disabled={pending || descriptionLength > 600 || descriptionDraft === (routine.description ?? "")}>{pending ? "Saving…" : "Save description"}</button><button className={`ghost-button ${styles.scheduleAction}`} type="button" disabled={pending} onClick={() => setEditingDescription(false)}>Cancel</button></div>
          </form> : <>
            <div className={styles.descriptionHeading}><span className="ui-label">Description</span>{canEditDescription ? <button className={`ghost-button ${styles.scheduleAction}`} type="button" disabled={pending} onClick={editDescription}><Pencil size={13} aria-hidden="true" /> Edit description</button> : null}</div>
            <p className={styles.descriptionText}>{routine.description || "No description yet."}</p>
          </>}
        </div>
        <dl className="ui-kv"><div><dt>Schedule</dt><dd><code>{routine.scheduleDisplay}</code></dd></div><div><dt>Workspace</dt><dd>{runtime.runtimeName}</dd></div><div><dt>Delivery</dt><dd>{routine.deliveryTarget || "Not reported"}</dd></div></dl>
      </details>
    </div>
    <div className={`ui-tile-trailing ${styles.scheduleActions}`}><button className={`secondary-button ${styles.scheduleAction}`} type="button" onClick={onView}>View results <ArrowUpRight size={13} aria-hidden="true" /></button>{runtime.canToggle && runtime.available ? <button className={`ghost-button ${styles.scheduleAction}`} disabled={pending} title={routine.enabled ? "Pause future runs" : "Resume future runs"} onClick={() => onToggle(routine, runtime)} type="button">{pending ? <LoaderCircle size={13} className="spin" /> : routine.enabled ? <Pause size={13} /> : <Play size={13} />}{pending ? "Confirming…" : routine.enabled ? "Pause" : "Resume"}</button> : null}{runtime.canRun && runtime.available ? <button className={`ghost-button ${styles.scheduleAction}`} disabled={pending} title="Run on the scheduler's next tick" onClick={() => onRun(routine, runtime)} type="button"><Play size={13} /> Run now</button> : null}{runtime.canRemove && runtime.available ? (confirmRemove ? <><button className={`ghost-button ${styles.scheduleAction}`} disabled={pending} onClick={() => setConfirmRemove(false)} type="button">Keep</button><button className={`ghost-button ${styles.scheduleAction} routine-danger`} disabled={pending} onClick={() => { setConfirmRemove(false); onRemove(routine, runtime); }} type="button"><Trash2 size={13} /> Delete schedule</button></> : <button className={`ghost-button ${styles.scheduleAction}`} disabled={pending} title="Delete this schedule (its past runs stay in history)" onClick={() => setConfirmRemove(true)} type="button"><Trash2 size={13} /> Delete</button>) : null}</div>
    {error ? <p className={styles.scheduleError} role="alert">{error}</p> : null}
  </article>;
}

type NewRoutine = { name: string; schedule: string; prompt: string; deliver?: string };
function NewRoutineForm({ runtimes, onCreate, onCancel }: { runtimes: RoutineRuntime[]; onCreate: (runtime: RoutineRuntime, draft: NewRoutine) => Promise<string | null>; onCancel: () => void }) {
  const id = useId();
  const [source, setSource] = useState(() => runtimes[0] ? scopeKey(runtimes[0]) : "");
  const [name, setName] = useState("");
  const [schedule, setSchedule] = useState("0 9 * * *");
  const [prompt, setPrompt] = useState("");
  const [deliver, setDeliver] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const runtime = runtimes.find((entry) => scopeKey(entry) === source);
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!runtime || saving) return;
    setSaving(true); setError(null);
    const failure = await onCreate(runtime, { name, schedule, prompt, ...(deliver ? { deliver } : {}) });
    if (failure) { setError(failure); setSaving(false); } else onCancel();
  }
  return <Panel className={styles.createPanel}><form className={styles.createForm} onSubmit={(event) => void submit(event)}>
    <h3>New routine</h3>
    <label className="ui-label" htmlFor={`${id}-agent`}>Executing Agent</label>
    <SelectField id={`${id}-agent`} value={source} onChange={(event) => setSource(event.target.value)} disabled={saving} required>
      {!runtime ? <option value="">Choose an available Agent</option> : null}
      {runtimes.map((entry) => <option key={scopeKey(entry)} value={scopeKey(entry)}>{entry.agentName ?? "Default"} · {entry.runtimeName}</option>)}
    </SelectField>
    <label className="ui-label" htmlFor={`${id}-name`}>Routine name</label><TextField id={`${id}-name`} value={name} onChange={(event) => setName(event.target.value)} maxLength={120} required disabled={saving} />
    <label className="ui-label" htmlFor={`${id}-schedule`}>Schedule</label><TextField id={`${id}-schedule`} value={schedule} onChange={(event) => setSchedule(event.target.value)} maxLength={64} required disabled={saving} aria-describedby={`${id}-timing`} />
    <p className="small muted" id={`${id}-timing`}>Cron expression in the Agent runtime’s time zone. For example, 0 9 * * * runs daily at 9 AM.</p>
    <label className="ui-label" htmlFor={`${id}-prompt`}>Task instructions</label><TextAreaField id={`${id}-prompt`} value={prompt} onChange={(event) => setPrompt(event.target.value)} maxLength={4000} rows={4} required disabled={saving} />
    <label className="ui-label" htmlFor={`${id}-deliver`}>Delivery target (optional)</label><TextField id={`${id}-deliver`} value={deliver} onChange={(event) => setDeliver(event.target.value)} maxLength={64} disabled={saving} />
    {error ? <p className={styles.scheduleError} role="alert">{error}</p> : null}
    <div className={styles.descriptionActions}><button className="primary-button" type="submit" disabled={saving || !runtime}>{saving ? "Creating…" : "Create routine"}</button><button className="ghost-button" type="button" onClick={onCancel} disabled={saving}>Cancel</button></div>
  </form></Panel>;
}

export function RoutinesWorkspace({ series, runtimeFilter, search, onOpen, initialSeriesKey, installationId }: {
  installationId?: string; initialSeriesKey?: string | null; series: RoutineSeries[]; runtimeFilter: string | null; search: string; onOpen: (task: KanbanTask) => void;
}) {
  const [creating, setCreating] = useState(false);
  const [catalog, setCatalog] = useState<RoutineCatalog | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const request = useRef<AbortController | null>(null);
  const mutations = useRef(new Set<string>());
  const revision = useRef(0);
  const mounted = useRef(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(initialSeriesKey ? `task:${initialSeriesKey}` : null);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [historyFilter, setHistoryFilter] = useState("all");
  const historyHeading = useRef<HTMLHeadingElement>(null);

  const load = useCallback(async () => {
    if (!mounted.current || request.current || mutations.current.size > 0) return;
    const controller = new AbortController();
    request.current = controller;
    const generation = revision.current;
    setLoading(true);
    try {
      const response = await fetch("/api/tasks/routines", { cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]) });
      const body = await response.json() as RoutineCatalog & { error?: string };
      if (!response.ok || !Array.isArray(body.runtimes)) throw new Error(body.error || "Schedules could not be loaded.");
      if (!mounted.current || controller.signal.aborted || generation !== revision.current) return;
      setCatalog((current) => ({ ...body, runtimes: body.runtimes.map((runtime) => runtime.available ? runtime : { ...runtime, routines: current?.runtimes.find((entry) => scopeKey(entry) === scopeKey(runtime))?.routines ?? [] }) }));
      setLoadError(null);
    } catch (error) {
      if (mounted.current && !controller.signal.aborted && generation === revision.current) setLoadError(error instanceof Error ? error.message : "Schedules could not be loaded.");
    } finally { if (request.current === controller) { request.current = null; if (mounted.current) setLoading(false); } }
  }, []);

  useEffect(() => {
    mounted.current = true;
    const kickoff = window.setTimeout(() => void load(), 0);
    return () => { mounted.current = false; request.current?.abort(); request.current = null; window.clearTimeout(kickoff); };
  }, [load]);
  useAdaptivePoll(() => void load(), { activeMs: 30_000, idleMs: 30_000, active: false });

  async function toggle(routine: ScheduledRoutine, runtime: RoutineRuntime) {
    const key = `${scopeKey(runtime)}:${routine.id}`;
    if (mutations.current.has(key)) return;
    mutations.current.add(key);
    revision.current++;
    request.current?.abort();
    setPending(new Set(mutations.current));
    setErrors((current) => ({ ...current, [key]: "" }));
    try {
      const response = await fetch("/api/tasks/routines", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...sourceInput(runtime), routineId: routine.id, enabled: !routine.enabled }), signal: AbortSignal.timeout(90_000) });
      const body = await response.json().catch(() => null) as { routine?: ScheduledRoutine; error?: string } | null;
      if (!response.ok || body?.routine?.id !== routine.id || !matchesSource(body.routine, runtime) || body.routine.enabled !== !routine.enabled) throw new Error(body?.error || "The schedule change could not be confirmed. Refresh before retrying.");
      if (mounted.current) setCatalog((current) => current ? { ...current, runtimes: current.runtimes.map((entry) => scopeKey(entry) !== scopeKey(runtime) ? entry : { ...entry, routines: entry.routines.map((item) => item.id === routine.id ? { ...item, ...body.routine! } : item) }) } : current);
    } catch (error) {
      if (mounted.current) setErrors((current) => ({ ...current, [key]: error instanceof Error && error.name !== "TimeoutError" ? error.message : "The schedule change could not be confirmed. Refresh schedules before retrying." }));
    } finally {
      mutations.current.delete(key);
      revision.current++;
      if (mounted.current) setPending(new Set(mutations.current));
    }
  }

  async function saveDescription(routine: ScheduledRoutine, runtime: RoutineRuntime, description: string): Promise<string | null> {
    const key = `${scopeKey(runtime)}:${routine.id}`;
    if (mutations.current.has(key)) return "Wait for the current change to finish.";
    mutations.current.add(key);
    revision.current++;
    request.current?.abort();
    setPending(new Set(mutations.current));
    try {
      const response = await fetch("/api/tasks/routines", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...sourceInput(runtime), routineId: routine.id, description }), signal: AbortSignal.timeout(45_000) });
      const body = await response.json().catch(() => null) as { routine?: ScheduledRoutine; error?: string } | null;
      if (!response.ok || body?.routine?.id !== routine.id || !matchesSource(body.routine, runtime) || body.routine.description !== description) throw new Error(body?.error || "The description change could not be confirmed. Refresh before retrying.");
      if (mounted.current) setCatalog((current) => current ? { ...current, runtimes: current.runtimes.map((entry) => scopeKey(entry) !== scopeKey(runtime) ? entry : { ...entry, routines: entry.routines.map((item) => item.id === routine.id ? { ...item, description } : item) }) } : current);
      return null;
    } catch (error) {
      return error instanceof Error && error.name !== "TimeoutError" ? error.message : "The description change could not be confirmed. Refresh before retrying.";
    } finally {
      mutations.current.delete(key);
      revision.current++;
      if (mounted.current) setPending(new Set(mutations.current));
    }
  }

  /** Run now / Delete: one POST, then the store is re-read (the worker
   *  verifies removes against the scheduler; a run only asks for the next
   *  tick, so the catalog refresh shows the outcome when it lands). */
  async function act(routine: ScheduledRoutine, runtime: RoutineRuntime, op: "run" | "remove") {
    const key = `${scopeKey(runtime)}:${routine.id}`;
    if (mutations.current.has(key)) return;
    mutations.current.add(key);
    revision.current++;
    request.current?.abort();
    setPending(new Set(mutations.current));
    setErrors((current) => ({ ...current, [key]: "" }));
    try {
      const response = await fetch("/api/tasks/routines", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...sourceInput(runtime), routineId: routine.id, op }), signal: AbortSignal.timeout(90_000) });
      const body = await response.json().catch(() => null) as { routine?: ScheduledRoutine; removed?: boolean; triggered?: boolean; error?: string } | null;
      if (!response.ok || (op === "remove" ? body?.removed !== true : body?.triggered !== true)) throw new Error(body?.error || (op === "remove" ? "The schedule could not be removed. Refresh before retrying." : "The run could not be triggered. Refresh before retrying."));
      if (mounted.current && op === "remove") setCatalog((current) => current ? { ...current, runtimes: current.runtimes.map((entry) => scopeKey(entry) !== scopeKey(runtime) ? entry : { ...entry, routines: entry.routines.filter((item) => item.id !== routine.id) }) } : current);
      if (mounted.current && op === "run") setErrors((current) => ({ ...current, [key]: "" }));
    } catch (error) {
      if (mounted.current) setErrors((current) => ({ ...current, [key]: error instanceof Error && error.name !== "TimeoutError" ? error.message : "The change could not be confirmed. Refresh schedules before retrying." }));
    } finally {
      mutations.current.delete(key);
      revision.current++;
      if (mounted.current) setPending(new Set(mutations.current));
    }
  }

  async function createRoutine(runtime: RoutineRuntime, draft: NewRoutine): Promise<string | null> {
    const key = `create:${scopeKey(runtime)}`;
    if (mutations.current.has(key)) return "Wait for the current creation to finish.";
    mutations.current.add(key); revision.current++; request.current?.abort(); setPending(new Set(mutations.current));
    try {
      const response = await fetch("/api/tasks/routines", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...sourceInput(runtime), op: "add", ...draft }), signal: AbortSignal.timeout(90_000) });
      const body = await response.json().catch(() => null) as { routine?: ScheduledRoutine; created?: boolean; error?: string } | null;
      if (!response.ok || body?.created !== true || !body.routine || !matchesSource(body.routine, runtime)) throw new Error(body?.error || "Creation could not be confirmed. Refresh before creating another.");
      if (mounted.current) setCatalog((current) => current ? { ...current, runtimes: current.runtimes.map((entry) => scopeKey(entry) !== scopeKey(runtime) ? entry : { ...entry, routines: [...entry.routines.filter((item) => item.id !== body.routine!.id), body.routine!] }) } : current);
      return null;
    } catch (error) { return error instanceof Error && error.name !== "TimeoutError" ? error.message : "Creation could not be confirmed. Refresh before creating another."; }
    finally { mutations.current.delete(key); revision.current++; if (mounted.current) setPending(new Set(mutations.current)); }
  }

  const query = search.trim().toLowerCase();
  const visibleSeries = useMemo(() => series.filter((entry) => !query || [entry.title, entry.assignee, ...entry.runs.map((run) => run.result ?? run.latestSummary)].some((value) => value?.toLowerCase().includes(query))), [series, query]);
  const runtimes = catalog?.runtimes.filter((runtime) => (installationId === undefined || runtime.installationId === installationId) && (runtimeFilter === null || runtime.runtimeId === runtimeFilter)).map((runtime) => loadError ? { ...runtime, available: false, canToggle: false, canRun: false, canRemove: false, canEditDescription: false, canAdd: false } : runtime) ?? [];
  const schedules = runtimes.flatMap((runtime) => runtime.routines.filter((routine) => !query || `${routine.name} ${routine.description ?? ""} ${routine.scheduleDisplay}`.toLowerCase().includes(query)).map((routine) => ({ routine, runtime })));
  const choices = [
    ...schedules.map(({ routine, runtime }) => ({ key: `schedule:${scopeKey(runtime)}:${routine.id}`, title: `${routine.name} · ${runtime.agentName ?? "Default"}`, activity: Date.parse(routine.lastRunAt ?? "") || 0 })),
    ...visibleSeries.map((entry) => ({ key: `task:${entry.key}`, title: `${entry.title} · ${entry.runs.length} runs`, activity: Date.parse(entry.latest.completedAt ?? entry.latest.createdAt ?? "") || 0 })),
  ];
  const selectedChoice = choices.find((entry) => entry.key === selectedKey) ?? [...choices].sort((a, b) => b.activity - a.activity)[0];
  const fallbackKey = selectedChoice?.key;
  useEffect(() => {
    if (selectedKey || loading || !fallbackKey) return;
    const settle = window.setTimeout(() => setSelectedKey((current) => current ?? fallbackKey), 0);
    return () => window.clearTimeout(settle);
  }, [selectedKey, loading, fallbackKey]);
  const selectedSchedule = schedules.find(({ routine, runtime }) => selectedChoice?.key === `schedule:${scopeKey(runtime)}:${routine.id}`);
  const selected = visibleSeries.find((entry) => selectedChoice?.key === `task:${entry.key}`) ?? null;
  function selectHistory(key: string, focus = false) {
    setSelectedKey(key); setSelectedRunId(null); setHistoryFilter("all");
    if (focus) requestAnimationFrame(() => { historyHeading.current?.focus({ preventScroll: true }); historyHeading.current?.scrollIntoView({ block: "start", behavior: "smooth" }); });
  }
  const history = selected?.runs.filter((run) => historyFilter === "all" || runOutcome(run) === historyFilter) ?? [];
  const selectedRun = history.find((run) => run.id === selectedRunId) ?? history[0] ?? null;
  const catalogUnavailable = Boolean(loadError || runtimes.some((runtime) => !runtime.available) || (installationId && runtimes.length === 0 && catalog?.runtimes.some((runtime) => !runtime.available)));
  const emptyIcon = loading && !catalog ? <LoaderCircle className="spin" /> : <CalendarClock />;

  return <div className={`${styles.workspace} routines-workspace`}>
    <section className={styles.schedulesSection} aria-labelledby="scheduled-routines-heading" aria-busy={loading && !catalog}>
      <header className="ui-section-head">
        <h2 className="ui-section-title" id="scheduled-routines-heading">Scheduled routines</h2>
        {catalog && !catalogUnavailable ? <span className="ui-section-count">{schedules.length}</span> : null}
        <div className="ui-section-actions">{runtimes.some((runtime) => runtime.canAdd && runtime.available) ? <button className="secondary-button" type="button" onClick={() => setCreating(true)} disabled={creating || pending.size > 0}>New routine</button> : null}<button className={`ghost-button ${styles.refresh}`} disabled={loading || pending.size > 0} onClick={() => void load()} type="button"><RefreshCw size={14} className={loading ? "spin" : undefined} aria-hidden="true" />{loading ? "Checking…" : "Refresh schedules"}</button></div>
      </header>
      {creating ? <NewRoutineForm runtimes={runtimes.filter((runtime) => runtime.canAdd && runtime.available)} onCreate={createRoutine} onCancel={() => setCreating(false)} /> : null}
      {/* With a catalog to fall back on the error is a note above the cards;
          with nothing to show, the empty state below carries it alone. */}
      {loadError && catalog ? <Note tone="attention" role="alert" className={styles.notice} icon={<CircleAlert aria-hidden="true" />}>{loadError} Showing the last schedules we could read.</Note> : null}
      {runtimes.filter((runtime) => !runtime.available && runtime.error).map((runtime) => <Note tone="attention" role="alert" className={styles.notice} icon={<CircleAlert aria-hidden="true" />} key={scopeKey(runtime)}>{runtime.runtimeName}: {runtime.error}</Note>)}
      {schedules.length ? <TileList gap="lg" className={styles.scheduleList}>{schedules.map(({ routine, runtime }, index) => <ScheduleCard key={`${scopeKey(runtime)}:${routine.id}`} index={index} routine={routine} runtime={runtime} onToggle={(item, target) => void toggle(item, target)} onRun={(item, target) => void act(item, target, "run")} onRemove={(item, target) => void act(item, target, "remove")} onSaveDescription={saveDescription} onView={() => selectHistory(`schedule:${scopeKey(runtime)}:${routine.id}`, true)} pending={pending.has(`${scopeKey(runtime)}:${routine.id}`)} error={errors[`${scopeKey(runtime)}:${routine.id}`]} />)}</TileList> : (
        <EmptyState
          className={styles.empty}
          role={loadError && !catalog ? "alert" : undefined}
          icon={emptyIcon}
          title={loading && !catalog ? "Reading your schedules…" : catalogUnavailable ? "Schedules are unavailable" : query ? "No schedules match this search" : "Set something on repeat"}
          description={loading && !catalog ? "Your run history is ready below." : catalogUnavailable ? `${loadError ?? "The scheduler did not answer."} Your run history is still available below.` : query ? "Try another schedule name or clear the search." : "Create a routine for an Agent, or ask it to schedule a recurring task. Its timing and next run will appear here."}
          actions={catalogUnavailable && !loading ? <button className="secondary-button" type="button" onClick={() => void load()}><RefreshCw size={14} aria-hidden="true" /> Try again</button> : undefined}
        />
      )}
    </section>
    <section aria-labelledby="routine-history-heading">
      <header className="ui-section-head">
        <h2 className="ui-section-title" id="routine-history-heading" tabIndex={-1} ref={historyHeading}>Run history</h2>
        {selected ? <span className="ui-section-count">{selected.runs.length} runs</span> : null}
      </header>
      {selectedChoice ? <Panel pad="none" className={styles.historyBrowser}>
        <div className={`ui-band ${styles.historyHeader}`}>
          <div className={styles.workflowIdentity}>{choices.length > 1 ? <SelectField label="Workflow" size="sm" className={styles.workflowChoice} aria-label="Choose a workflow" value={selectedChoice.key} onChange={(event) => selectHistory(event.target.value)}>{choices.map((entry) => <option value={entry.key} key={entry.key}>{entry.title}</option>)}</SelectField> : <h3>{selectedSchedule?.routine.name ?? selected?.title}</h3>}<p>{selectedSchedule ? `Scheduled routine · ${selectedSchedule.runtime.runtimeName}` : selected?.assignee ? agentLabel(selected.assignee) : "Unassigned"}</p></div>
          {selected ? <SelectField size="sm" className={styles.outcomeFilter} aria-label="Filter execution history" value={historyFilter} onChange={(event) => setHistoryFilter(event.target.value)}><option value="all">All outcomes</option><option value="ok">Completed</option><option value="failed">Interrupted</option><option value="live">In progress</option><option value="pending">Queued</option></SelectField> : null}
        </div>
        {selectedSchedule ? <ScheduledRoutineHistory key={selectedChoice.key} routine={selectedSchedule.routine} runtimeId={selectedSchedule.runtime.runtimeId} installationId={selectedSchedule.runtime.installationId} onInteraction={() => setSelectedKey(selectedChoice.key)} /> : selected ? <>
        <div className={`ui-split ${styles.runLayout}`}>
          <div className={`ui-split-list ${styles.runList}`} role="group" aria-label="Choose an execution">{history.map((run) => { const number = selected.runs.indexOf(run) + 1; const outcome = runOutcome(run); const active = selectedRun?.id === run.id; return <button type="button" className="ui-tile" data-size="sm" data-selected={active || undefined} key={run.id} aria-label={`View run ${number} · ${dateLabel(run.createdAt)}`} aria-pressed={active} onClick={() => { setSelectedKey(selectedChoice.key); setSelectedRunId(run.id); }}><span className="ui-tile-leading" data-tone={outcomeLeading[outcome]}>{outcome === "ok" ? <Check /> : outcome === "failed" ? <CircleAlert /> : <Clock3 />}</span><span className="ui-tile-body"><strong className={styles.runWhen}>{dateLabel(run.createdAt)}</strong><small className={styles.runMeta}>{outcomeLabel[outcome]}{number === 1 ? <em>Latest</em> : null}</small></span></button>; })}{!history.length ? <p className={styles.noRuns}>No matching runs</p> : null}</div>
          <article className={`ui-split-detail ${styles.result} routine-result-preview`}>{selectedRun ? <><header className={styles.resultHeader}><Pill className="routine-state" tone={outcomeTone[runOutcome(selectedRun)]} dot>{outcomeLabel[runOutcome(selectedRun)]}</Pill><span>{relative(selectedRun.completedAt ?? selectedRun.startedAt ?? selectedRun.createdAt)}</span></header><div className={styles.resultBody}>{selectedRun.result || selectedRun.latestSummary ? <ChatMarkdown content={selectedRun.result || selectedRun.latestSummary || ""} /> : <EmptyState tone="plain" className={styles.resultEmpty} icon={<FileText />} title={selectedRun.status === "running" ? "This run is in progress." : "No written result yet."} description={selectedRun.status === "running" ? "Its result will appear here." : selectedRun.blockReason || "This run has no written result yet."} />}</div>
            <footer className={styles.resultFooter}><span>{selectedRun.attachments.length > 0 ? `${selectedRun.attachments.length} attachment${selectedRun.attachments.length === 1 ? "" : "s"}` : ""}</span><button className="secondary-button" type="button" onClick={() => onOpen(selectedRun)}>Open run details <ArrowUpRight size={14} aria-hidden="true" /></button></footer>
          </> : <EmptyState tone="plain" className={styles.resultEmpty} icon={<FileText />} title="No runs have this outcome." actions={<button className="secondary-button" type="button" onClick={() => setHistoryFilter("all")}>Show all outcomes</button>} />}</article>
        </div>
      </> : null}</Panel> : (
        <EmptyState
          className={styles.empty}
          icon={<Repeat2 />}
          title={query ? "No run history matches" : "Your results, kept together"}
          description={query ? "Try another task name or clear the search." : "Scheduled outputs and repeated task results will appear here after work runs."}
        />
      )}
    </section>
  </div>;
}
