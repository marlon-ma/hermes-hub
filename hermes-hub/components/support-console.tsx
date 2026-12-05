"use client";

import "../app/styles/support.css";
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CreditCard,
  Copy,
  HelpCircle,
  LoaderCircle,
  MessageSquareText,
  Play,
  RefreshCw,
  Search,
  ShieldCheck,
  Square,
  Wallet,
  X,
} from "lucide-react";
import { useEffect, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { WorkspacePageHeader } from "@/components/workspace-page";
import { SaadMascot } from "@/components/saad-mascot";
import { Inline, Note, Panel, PanelBand, Pill, SearchField, SelectField, StatusDot, TextAreaField, Tile, TileList, Toolbar, Well, type PillTone } from "@/components/ui";
import {
  clusterStats,
  type SupportCluster,
  type SupportClusterId,
} from "@/lib/support-clusters";
import type { CustomerSupportCase } from "@/lib/intercom/customer-support";
import {
  consumeSupportAnalysis,
  generateSupportDraft,
  type SupportDraftState,
} from "@/lib/hermes/support-draft-client";

const STATUS_OPTIONS = ["New", "In progress", "Draft ready", "Escalated"] as const;
const STATUS_KEY = "support-cluster-status";
const STATUS_TONES: Record<string, PillTone> = { "In progress": "accent", "Draft ready": "positive", Escalated: "attention" };

const CLUSTER_ICONS: Record<SupportClusterId, typeof ShieldCheck> = {
  kyc: ShieldCheck,
  accounts: Building2,
  cards: CreditCard,
  transfers: Wallet,
  other: HelpCircle,
};

function timeAgo(value: string) {
  const minutes = Math.max(0, Math.round((Date.now() - new Date(value).getTime()) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function caseState(supportCase: CustomerSupportCase): { label: string; tone: PillTone } {
  if (supportCase.open && supportCase.waitingSince) return { label: "Waiting on us", tone: "attention" };
  if (supportCase.open) return { label: "Open", tone: "info" };
  return { label: "Closed", tone: "neutral" };
}

export function SupportConsole({
  clusters,
  connected,
  error,
  recoveryPrincipal,
}: {
  clusters: SupportCluster[];
  connected: boolean;
  error: string | null;
  recoveryPrincipal: string;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(clusters[0]?.id ?? null);
  const router = useRouter();
  const [refreshing, startRefresh] = useTransition();
  const [statuses, setStatuses] = useState<Record<string, string>>({});
  const [query, setQuery] = useState("");
  const [caseFilter, setCaseFilter] = useState<"all" | "open" | "waiting" | "unread">("all");
  const [draftCache] = useState(() => new Map<string, SupportDraftState>());
  const statusKey = `${STATUS_KEY}:${recoveryPrincipal}`;
  useEffect(() => {
    let stored: Record<string, string> = {};
    try {
      const value: unknown = JSON.parse(window.localStorage.getItem(statusKey) || "{}");
      if (value && typeof value === "object" && !Array.isArray(value)) {
        stored = Object.fromEntries(Object.entries(value).filter(([, status]) => typeof status === "string" && STATUS_OPTIONS.some((option) => option === status)));
      }
    } catch { /* Status labels are optional local preferences. */ }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setStatuses(stored);
  }, [statusKey]);
  const searchTerms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const filteredClusters = clusters.map((cluster) => ({
    ...cluster,
    cases: cluster.cases.filter((item) => {
      if (caseFilter === "open" && !item.open) return false;
      if (caseFilter === "waiting" && !(item.open && item.waitingSince)) return false;
      if (caseFilter === "unread" && item.read) return false;
      const text = `${cluster.label} ${item.id} ${item.customer} ${item.subject} ${item.preview} ${(item.tags ?? []).join(" ")}`.toLocaleLowerCase();
      return searchTerms.every((term) => text.includes(term));
    }),
  })).filter((cluster) => cluster.cases.length > 0);
  const selected = filteredClusters.find((cluster) => cluster.id === selectedId) ?? filteredClusters[0] ?? null;
  const totals = clusters.reduce(
    (acc, cluster) => {
      const stats = clusterStats(cluster);
      acc.open += stats.open;
      acc.unread += stats.unread;
      acc.waiting += stats.waiting;
      acc.loaded += stats.total;
      return acc;
    },
    { open: 0, unread: 0, waiting: 0, loaded: 0 },
  );
  const matchingCount = filteredClusters.reduce((count, cluster) => count + cluster.cases.length, 0);
  const filtersActive = Boolean(query.trim()) || caseFilter !== "all";

  function clearFilters() {
    setQuery("");
    setCaseFilter("all");
  }

  function setStatus(clusterId: string, status: string) {
    const next = { ...statuses, [clusterId]: status };
    setStatuses(next);
    try {
      window.localStorage.setItem(statusKey, JSON.stringify(next));
    } catch {
      // best-effort preference.
    }
  }

  const triageSelect = selected ? (
    <SelectField
      className="support-status-select"
      label="Your triage"
      size="sm"
      title="Saved in this browser; does not change Intercom"
      value={statuses[selected.id] ?? "New"}
      onChange={(event) => setStatus(selected.id, event.target.value)}
    >
      {STATUS_OPTIONS.map((option) => <option key={option} value={option}>{option}</option>)}
    </SelectField>
  ) : null;

  return (
    <div className="support-console workspace-page">
      <WorkspacePageHeader
        className="support-console-head"
        eyebrow="Customer operations"
        title="Support"
        description="Find the issue, understand the cause, prepare the reply."
        actions={<div className="support-console-health">
          <Pill className="support-console-status" data-state={connected ? "ok" : "bad"} size="lg" tone={connected ? "positive" : "attention"}>
            <StatusDot live={connected} tone={connected ? "positive" : "attention"} />
            {connected ? "Intercom connected" : "Intercom needs attention"}
          </Pill>
          <button className="secondary-button" disabled={refreshing} onClick={() => startRefresh(() => router.refresh())} type="button">
            <RefreshCw aria-hidden="true" className={refreshing ? "spin" : undefined} size={14} /> {refreshing ? "Refreshing…" : "Refresh"}
          </button>
        </div>}
      />

      {connected ? (
        <div className="support-workbench">
          <Toolbar className="support-toolbar">
            <div className="support-overview workspace-filters" aria-label="Filter conversations">
              {([
                ["all", "All conversations", totals.loaded],
                ["waiting", "Waiting on us", totals.waiting],
                ["unread", "Unread", totals.unread],
                ["open", "Open", totals.open],
              ] as const).map(([filter, label, count]) => (
                <button key={filter} type="button" aria-pressed={caseFilter === filter} onClick={() => setCaseFilter(filter)}>
                  <span>{label}</span><strong>{count}</strong>
                </button>
              ))}
            </div>
            <SearchField
              className="support-search"
              aria-label="Search support conversations"
              placeholder="Search customer, issue or case ID…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </Toolbar>
          <Inline className="support-result-summary" justify="between">
            <p role="status">{filtersActive ? `${matchingCount} of ${totals.loaded} conversations match` : `Newest ${totals.loaded} conversations from Intercom`}</p>
            {filtersActive && matchingCount > 0 ? <button className="support-clear" type="button" onClick={clearFilters}><X size={13} aria-hidden="true" /> Clear filters</button> : null}
          </Inline>
        </div>
      ) : null}

      {error ? (
        <Note className="support-error" icon={<AlertTriangle aria-hidden="true" size={15} />} role="alert" tone="attention">{error}</Note>
      ) : null}

      {clusters.length === 0 ? (
        <div className="ui-empty support-empty" data-tone="raised">
          <SaadMascot state="resting" size="compact" />
          <h2 className="ui-empty-title">{connected ? "No conversations in this sample" : "Intercom is unavailable"}</h2>
          <p className="ui-empty-description">{connected ? "No conversations were returned for this view." : "Check your Intercom connection, then refresh to load conversations."}</p>
          {!connected ? <div className="ui-empty-actions"><Link className="secondary-button" href="/connections#apps">Open connections</Link></div> : null}
        </div>
      ) : filteredClusters.length === 0 ? (
        <div className="ui-empty support-filter-empty" role="status">
          <span className="ui-empty-icon"><Search aria-hidden="true" /></span>
          <h2 className="ui-empty-title">No matching conversations</h2>
          <p className="ui-empty-description">Try a different search or show all conversations in this sample.</p>
          <div className="ui-empty-actions"><button className="secondary-button" type="button" onClick={clearFilters}>Clear filters</button></div>
        </div>
      ) : (
        <div className="support-layout ui-split">
          <div className="support-mobile-topics">
            <SelectField className="support-topic-select" label="Topic" value={selected?.id ?? ""} onChange={(event) => setSelectedId(event.target.value)}>
              {filteredClusters.map((cluster) => <option key={cluster.id} value={cluster.id}>{cluster.label} ({cluster.cases.length})</option>)}
            </SelectField>
            {selected ? (
              <SelectField
                className="support-status-select"
                label="Triage"
                title="Saved in this browser; does not change Intercom"
                value={statuses[selected.id] ?? "New"}
                onChange={(event) => setStatus(selected.id, event.target.value)}
              >
                {STATUS_OPTIONS.map((option) => <option key={option} value={option}>{option}</option>)}
              </SelectField>
            ) : null}
          </div>
          <aside className="support-clusters ui-split-list" aria-label="Issue clusters">
            <div className="support-clusters-heading support-column-head"><span className="ui-eyebrow" data-tone="muted">Topics</span><span className="ui-section-count">{filteredClusters.length}</span></div>
            <Well className="support-clusters-well">
            <TileList className="support-cluster-list">
              {filteredClusters.map((cluster) => {
                const stats = clusterStats(cluster);
                const Icon = CLUSTER_ICONS[cluster.id];
                const active = selected?.id === cluster.id;
                const status = statuses[cluster.id] ?? "New";
                return (
                  <Tile
                    aria-pressed={active}
                    className="support-cluster-row"
                    data-active={active}
                    description={stats.waiting > 0 ? `${stats.open} open · ${stats.waiting} waiting` : `${stats.open} open`}
                    key={cluster.id}
                    leading={<Icon aria-hidden="true" />}
                    leadingTone={active ? "accent" : undefined}
                    onClick={() => setSelectedId(cluster.id)}
                    selected={active}
                    size="sm"
                    title={cluster.label}
                    trailing={status !== "New"
                      ? <Pill data-status={status} tone={STATUS_TONES[status] ?? "neutral"}>{status}</Pill>
                      : <Pill className="support-cluster-count" tone={active ? "accent" : "neutral"}>{stats.total}</Pill>}
                  />
                );
              })}
            </TileList>
            </Well>
          </aside>

          {selected ? (
            <ClusterDetail
              cluster={selected}
              recoveryPrincipal={recoveryPrincipal}
              draftCache={draftCache}
              key={selected.id}
              triage={triageSelect}
            />
          ) : null}
        </div>
      )}
    </div>
  );
}

function CaseRow({ index, onOpen, supportCase, onRef }: { index: number; onOpen: () => void; supportCase: CustomerSupportCase; onRef: (element: HTMLButtonElement | null) => void }) {
  const state = caseState(supportCase);
  const unread = !supportCase.read;
  return (
    <Tile
      align="start"
      className="support-case-row"
      data-unread={unread}
      description={<>
        <span className="support-case-byline">{supportCase.customer} · {timeAgo(supportCase.updatedAt)} ago{supportCase.priority === "High" ? <em className="support-case-priority">High priority</em> : null}</span>
        <span className="support-case-snippet">{supportCase.preview}</span>
      </>}
      index={index}
      leading={<StatusDot className="support-case-dot" data-unread={unread} tone={unread ? "accent" : "muted"} />}
      leadingTone="bare"
      onClick={onOpen}
      ref={onRef}
      title={<><strong>{supportCase.subject}</strong>{unread ? <span className="sr-only">Unread</span> : null}</>}
      trailing={<Pill tone={state.tone}>{state.label}</Pill>}
    />
  );
}

function CaseDetailPanel({
  onBack,
  supportCase,
  recoveryPrincipal,
  draftCache,
}: {
  onBack: () => void;
  supportCase: CustomerSupportCase;
  recoveryPrincipal: string;
  draftCache: Map<string, SupportDraftState>;
}) {
  const [draft, commitDraft] = useState<SupportDraftState>(() => draftCache.get(supportCase.id) ?? { content: "", error: null, running: false, verified: false });
  const draftRef = useRef(draft);
  function setDraft(next: SupportDraftState | ((current: SupportDraftState) => SupportDraftState)) {
    const value = typeof next === "function" ? next(draftRef.current) : next;
    draftRef.current = value;
    draftCache.set(supportCase.id, value);
    commitDraft(value);
  }
  const [copyNote, setCopyNote] = useState<string | null>(null);
  const draftAbort = useRef<AbortController | null>(null);
  const draftEditable = draft.verified && !draft.running && !draft.error;
  const draftReady = draftEditable && Boolean(draft.content.trim());
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  const state = caseState(supportCase);

  useEffect(() => { titleRef.current?.focus({ preventScroll: true }); }, []);

  useEffect(() => () => {
    draftAbort.current?.abort();
    const cached = draftCache.get(supportCase.id);
    if (cached?.running) draftCache.set(supportCase.id, { ...cached, running: false, verified: false, error: "Draft generation was interrupted. Generate it again to complete the reply." });
  }, [draftCache, supportCase.id]);

  async function generate() {
    if (draftAbort.current) return;
    const controller = new AbortController();
    draftAbort.current = controller;
    setCopyNote(null);
    setDraft({ content: "", error: null, running: true, verified: false });
    try {
      await generateSupportDraft(supportCase, (next) => {
        if (!controller.signal.aborted) setDraft(next);
      }, recoveryPrincipal, controller.signal);
    } catch (cause) {
      if (!controller.signal.aborted) {
        setDraft((current) => ({
          ...current,
          running: false,
          error: cause instanceof Error ? cause.message : "Draft generation failed. Please try again.",
        }));
      }
    } finally {
      if (draftAbort.current === controller) draftAbort.current = null;
    }
  }

  async function copyDraft() {
    if (!draftReady) return;
    try {
      await navigator.clipboard.writeText(draft.content);
      setCopyNote("Copied. Review the reply before sending it in Intercom.");
    } catch {
      setCopyNote("Clipboard unavailable. Select the reply text and copy it manually.");
    }
  }

  return (
    <div className="support-case-detail">
      <header className="support-case-detail-head">
        <button aria-label="Back to cases" className="secondary-button support-case-back" onClick={onBack} type="button">
          <ChevronLeft aria-hidden="true" size={16} /> Cases
        </button>
        <div className="support-case-detail-title">
          <span className="ui-eyebrow" data-tone="muted">{supportCase.id}</span>
          <h3 ref={titleRef} tabIndex={-1}>{supportCase.subject}</h3>
        </div>
        <div className="support-case-detail-chips">
          <Pill data-state={state.label} tone={state.tone}>{state.label}</Pill>
          {supportCase.priority === "High" ? <Pill data-priority="High" tone="attention">High priority</Pill> : null}
        </div>
      </header>

      <Inline className="support-case-meta">
        <span>{supportCase.customer}</span>
        <span>{supportCase.channel}</span>
        <span>{timeAgo(supportCase.updatedAt)} ago</span>
      </Inline>

      <div className="support-case-message">
        <span aria-hidden="true">{supportCase.customer.slice(0, 1).toUpperCase()}</span>
        <p>{supportCase.preview}</p>
      </div>

      <div className="support-case-actions">
        <button className="primary-button" disabled={draft.running} onClick={() => void generate()} type="button">
          {draft.running ? <LoaderCircle className="spin" size={15} /> : <MessageSquareText size={15} />}
          {draft.running ? "Reading thread and drafting…" : draft.content ? "Regenerate draft" : "Generate draft"}
        </button>
        <span className="support-actions-note">
          <CheckCircle2 size={13} /> Review and copy · nothing is sent
        </span>
      </div>

      {draft.verified || draft.running || draft.content || draft.error ? (
        <Panel aria-busy={draft.running} aria-label="Reply draft" className="support-panel support-draft" pad="none" tone="soft">
          <div className="support-panel-title">
            <strong>Reply draft</strong>
            <button className="secondary-button" disabled={!draftReady} onClick={() => void copyDraft()} type="button">
              <Copy size={14} /> Copy draft
            </button>
          </div>
          <div className="support-draft-body">
            <p className="support-actions-note" role="status">
              {draft.running ? <LoaderCircle aria-hidden="true" className="spin" size={13} /> : draft.error ? <AlertTriangle aria-hidden="true" size={13} /> : <CheckCircle2 aria-hidden="true" size={13} />}
              {draft.running ? "Preparing a reply from the complete Intercom thread…"
                : draft.error ? "Draft incomplete — review the error and generate it again."
                  : "Intercom thread read. Review and edit the reply before copying."}
            </p>
            {draft.error ? <Note className="support-error" icon={<AlertTriangle aria-hidden="true" size={14} />} role="alert" tone="attention">{draft.error}</Note> : null}
            {draft.content || draftEditable ? (
              <TextAreaField
                aria-label="Reply draft text"
                className="support-draft-editor"
                onChange={(event) => { setDraft((current) => ({ ...current, content: event.target.value })); setCopyNote(null); }}
                readOnly={!draftEditable}
                rows={8}
                value={draft.content}
              />
            ) : null}
            {copyNote ? <p className="support-actions-note" role="status">{copyNote}</p> : null}
          </div>
        </Panel>
      ) : null}
    </div>
  );
}

function ClusterDetail({
  cluster,
  triage,
  recoveryPrincipal,
  draftCache,
}: {
  cluster: SupportCluster;
  triage: React.ReactNode;
  recoveryPrincipal: string;
  draftCache: Map<string, SupportDraftState>;
}) {
  const stats = clusterStats(cluster);
  const [analysis, setAnalysis] = useState<string>("");
  const [running, setRunning] = useState(false);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [selectedCaseId, setSelectedCaseId] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const caseButtons = useRef(new Map<string, HTMLButtonElement>());
  const restoreCaseFocus = useRef<string | null>(null);
  const selectedCase = cluster.cases.find((supportCase) => supportCase.id === selectedCaseId) ?? null;

  useEffect(() => () => { abortRef.current?.abort(); }, []);
  useEffect(() => {
    if (selectedCase || !restoreCaseFocus.current) return;
    caseButtons.current.get(restoreCaseFocus.current)?.focus({ preventScroll: true });
    restoreCaseFocus.current = null;
  }, [selectedCase]);

  async function runAnalysis() {
    if (abortRef.current) return;
    setAnalysis("");
    setAnalysisError(null);
    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    try {
      const response = await fetch("/api/support/analyze", {
        body: JSON.stringify({ theme: cluster.label, themeId: cluster.id }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
        signal: controller.signal,
      });
      await consumeSupportAnalysis(response, setAnalysis);
    } catch (cause) {
      if (!controller.signal.aborted) {
        setAnalysisError(cause instanceof Error ? cause.message : "Analysis failed.");
      }
    } finally {
      abortRef.current = null;
      setRunning(false);
    }
  }

  function stop() {
    abortRef.current?.abort();
    setAnalysisError("Analysis stopped. Any text below is incomplete.");
  }

  return (
    <section className="support-cluster-detail ui-split-detail">
      <div className="support-cluster-head support-column-head">
        <div className="support-cluster-title">
          <h2>{cluster.label}</h2>
          <small>{cluster.description}</small>
        </div>
        {triage}
      </div>

      <Panel className="support-panel support-conversations" pad="none">
        <PanelBand
          actions={!selectedCase ? <>
            <Pill dot tone={stats.waiting > 0 ? "attention" : "neutral"}>{stats.waiting} waiting</Pill>
            <Pill dot tone={stats.unread > 0 ? "accent" : "neutral"}>{stats.unread} unread</Pill>
          </> : <Pill tone="neutral">{cluster.label}</Pill>}
          title={selectedCase ? "Conversation" : `${stats.total} conversations`}
        />
        {selectedCase ? (
          <CaseDetailPanel key={selectedCase.id} onBack={() => { restoreCaseFocus.current = selectedCase.id; setSelectedCaseId(null); }} supportCase={selectedCase} recoveryPrincipal={recoveryPrincipal} draftCache={draftCache} />
        ) : (
          <TileList className="support-case-list">
            {cluster.cases.map((supportCase, index) => (
              <CaseRow
                index={index}
                key={supportCase.id}
                onOpen={() => setSelectedCaseId(supportCase.id)}
                onRef={(element) => { if (element) caseButtons.current.set(supportCase.id, element); else caseButtons.current.delete(supportCase.id); }}
                supportCase={supportCase}
              />
            ))}
          </TileList>
        )}
      </Panel>

      <details className="support-analysis-disclosure ui-panel" data-tone="soft" data-pad="none">
        <summary>
          <ChevronRight aria-hidden="true" className="support-analysis-caret" size={16} />
          <span>Topic analysis</span>
          <small>Investigate causes across this topic</small>
        </summary>
        <div className="support-analysis-body">
          <div className="support-analysis-toolbar">
            <p className="support-analysis-status">
              {running ? <LoaderCircle aria-hidden="true" className="spin" size={13} /> : analysis && !analysisError ? <CheckCircle2 aria-hidden="true" size={13} /> : <ShieldCheck aria-hidden="true" size={13} />}
              {running ? "Ask Stack is checking Intercom, Sentry, GitHub and the database…"
                : analysisError ? "No complete analysis is available."
                  : analysis ? "Complete · read-only, nothing was changed."
                    : "Runs on demand across Intercom, Sentry, GitHub and the database · read-only"}
            </p>
            {running ? (
              <button className="support-stop" onClick={stop} type="button"><Square size={12} /> Stop</button>
            ) : (
              <button className="support-run" onClick={() => void runAnalysis()} type="button">
                <Play size={12} /> Run analysis
              </button>
            )}
          </div>
          {analysisError ? <Note className="support-error" icon={<AlertTriangle aria-hidden="true" size={14} />} role="alert" tone="attention">{analysisError}</Note> : null}
          {running ? (
            <div className="support-analysis-stream">
              <pre>{analysis || "Waiting for the first findings…"}</pre>
            </div>
          ) : analysis ? (
            <div className="support-analysis">{analysis.split("\n").map((line, index) => (
              <p key={index} data-section={line.startsWith("## ")}>{line || " "}</p>
            ))}</div>
          ) : null}
        </div>
      </details>
    </section>
  );
}
