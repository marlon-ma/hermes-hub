"use client";

import {
  ArrowLeft,
  BookOpenCheck,
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  Headphones,
  Inbox,
  MessageSquareText,
  Settings2,
  ShieldCheck,
  Sparkles,
  UserRoundCheck,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { SaadMascot } from "@/components/saad-mascot";
import { EmptyState, Inline, Panel, Pill, SearchField, SegmentedTabs, StatTiles, StatusDot, Tile, TileList, type PillTone } from "@/components/ui";
import { selectVisibleSupportCase } from "@/lib/hermes/support-draft";
import { generateSupportDraft, type SupportDraftState as DraftState } from "@/lib/hermes/support-draft-client";

type AgentTab = "inbox" | "activity" | "knowledge" | "settings";
type SupportCase = {
  channel: string;
  id: string;
  customer: string;
  subject: string;
  preview: string;
  open: boolean;
  priority: "High" | "Normal";
  read: boolean;
  state: "closed" | "open" | "snoozed";
  updatedAt: string;
  waitingSince: string | null;
};

type SupportInboxData = {
  cases: SupportCase[];
  connected: boolean;
  error?: string;
  metrics: {
    fetchedCount: number;
    openCount: number;
    totalCount: number;
    unreadCount: number;
    waitingCount: number;
  };
};

type InboxState =
  | { data: null; error: null; loading: true }
  | { data: SupportInboxData; error: null; loading: false }
  | { data: null; error: string; loading: false };

const emptyMetrics = { fetchedCount: 0, openCount: 0, totalCount: 0, unreadCount: 0, waitingCount: 0 };

function ageFrom(value: string) {
  const elapsed = Math.max(0, Date.now() - new Date(value).getTime());
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function caseStatus(supportCase: SupportCase) {
  if (supportCase.state === "closed") return "Resolved";
  if (supportCase.waitingSince) return "Waiting on us";
  if (!supportCase.read) return "Unread";
  return supportCase.state === "snoozed" ? "Snoozed" : "Open";
}

const STATUS_TONES: Record<string, PillTone> = { "Waiting on us": "attention", Unread: "accent", Open: "info", "Ready to send": "positive" };

const tabs: ReadonlyArray<{ id: AgentTab; label: string; icon: typeof Inbox }> = [
  { id: "inbox", label: "Inbox", icon: Inbox },
  { id: "activity", label: "Activity", icon: Sparkles },
  { id: "knowledge", label: "Knowledge gaps", icon: BookOpenCheck },
  { id: "settings", label: "Settings", icon: Settings2 },
];

function AgentRoster({ inbox, onOpen }: { inbox: InboxState; onOpen: () => void }) {
  const metrics = inbox.data?.metrics ?? emptyMetrics;
  const connected = Boolean(inbox.data?.connected);
  const connectionLabel = inbox.loading
    ? "Checking Intercom…"
    : connected
      ? "Live · Intercom connected"
      : "Intercom needs attention";
  return (
    <div className="agent-home">
      <section className="agent-home-intro">
        <div>
          <div className="ui-eyebrow">Intercom workspace</div>
          <h2>Support work, with a human at the boundary.</h2>
          <p>The real service. Reads conversations, drafts replies, sends nothing.</p>
        </div>
        <div className="agent-home-pulse">
          <StatusDot live={connected} tone={connected ? "positive" : "attention"} />
          <strong>{connected ? "1 agent active" : "Agent setup required"}</strong>
          <small>{inbox.loading ? "Checking the support inbox" : `Watching ${metrics.openCount} open cases`}</small>
        </div>
      </section>

      <section className="agent-card-grid">
        <Panel as="button" className="agent-product-card agent-product-card-featured" interactive onClick={onOpen} pad="lg" type="button">
          <div className="agent-product-icon"><Headphones size={24} /></div>
          <div className="agent-product-main">
            <Pill dot tone={connected ? "positive" : "attention"}>{connectionLabel}</Pill>
            <h3>Customer Support</h3>
            <p>Triages questions, drafts replies, escalates the rest.</p>
          </div>
          <ChevronRight className="agent-product-arrow" size={20} />
          <StatTiles
            className="agent-product-stats"
            items={[
              { label: "Open", value: metrics.openCount },
              { label: "Waiting", value: metrics.waitingCount },
              { label: "Unread", value: metrics.unreadCount },
            ]}
          />
        </Panel>
      </section>
    </div>
  );
}

function CaseDetail({
  draft,
  onGenerate,
  supportCase,
}: {
  draft: DraftState | undefined;
  onGenerate: () => void;
  supportCase: SupportCase;
}) {
  const status = caseStatus(supportCase);
  const draftReady = Boolean(
    draft?.verified && !draft.running && !draft.error && draft.content.trim(),
  );
  const draftStatus = draft?.running
    ? "Generating…"
    : draftReady
      ? "Draft ready"
      : draft?.error
        ? "Draft failed"
        : "Not generated";
  const draftTone: PillTone = draft?.running ? "accent" : draftReady ? "positive" : draft?.error ? "attention" : "neutral";
  const evidenceStatus = draft?.verified
    ? "Intercom source verified"
    : draft?.running
      ? "Verifying Intercom source…"
      : draft?.error
        ? "Intercom source not verified"
        : "Intercom verification pending";
  const draftAnnouncement = draft?.running
    ? draft.verified
      ? "Intercom conversation verified. The draft is still generating."
      : "Generating a draft and verifying the Intercom conversation."
    : draft?.error
      ? ""
      : draftReady
        ? "Draft ready. Intercom source verified."
        : "";
  return (
    <article className="support-case-detail">
      <header>
        <div>
          <span className="ui-eyebrow support-case-kicker" data-tone="muted">{supportCase.id} · {supportCase.channel}</span>
          <h3>{supportCase.subject}</h3>
          <p>{supportCase.customer} · {ageFrom(supportCase.updatedAt)} ago</p>
        </div>
        <Pill className="case-priority" data-priority={supportCase.priority} tone={supportCase.priority === "High" ? "attention" : "neutral"}>{supportCase.priority}</Pill>
      </header>
      <div className="customer-message"><span aria-hidden="true">{supportCase.customer.slice(0, 1).toUpperCase()}</span><p>{supportCase.preview}</p></div>
      <Panel as="section" className="agent-reasoning-card" pad="sm" tone="soft">
        <div className="agent-reasoning-head"><span><Sparkles size={15} /> Company Brain assessment</span><Pill tone={STATUS_TONES[status] ?? "neutral"}>{status}</Pill></div>
        <p>Live from Intercom. Drafting and sending stay separate.</p>
        <Inline className="evidence-list" gap="sm">
          <Pill tone={draft?.verified ? "positive" : "attention"}>{draft?.verified ? <CheckCircle2 aria-hidden="true" /> : <CircleAlert aria-hidden="true" />} {evidenceStatus}</Pill>
          <Pill tone="positive"><ShieldCheck aria-hidden="true" /> Read-only connection · no automatic sends</Pill>
        </Inline>
      </Panel>
      <Panel as="section" className="draft-reply" pad="sm" tone="soft">
        <div aria-live="polite" className="sr-only" role="status">{draftAnnouncement}</div>
        <div className="draft-reply-head"><span>Suggested reply</span><Pill tone={draftTone}>{draftStatus}</Pill></div>
        <p role={draft?.error ? "alert" : undefined}>{draft?.error || draft?.content || "Generate a draft. Sending stays disabled until a human approves."}</p>
      </Panel>
      <div className="support-case-actions"><button className="secondary-button" disabled type="button"><UserRoundCheck size={15} /> Escalate</button><button className="primary-button" disabled={draft?.running} onClick={onGenerate} type="button"><MessageSquareText size={15} /> {draft?.content ? "Regenerate draft" : "Generate draft"}</button></div>
    </article>
  );
}

function SupportInbox({ cases, recoveryPrincipal }: { cases: SupportCase[]; recoveryPrincipal: string }) {
  const [selectedId, setSelectedId] = useState(() => cases[0]?.id ?? "");
  const [filter, setFilter] = useState<"open" | "resolved" | "waiting">("open");
  const [query, setQuery] = useState("");
  const [drafts, setDrafts] = useState<Record<string, DraftState>>({});
  const visibleCases = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return cases.filter((item) => {
      const matchesFilter = filter === "resolved"
        ? item.state === "closed"
        : filter === "waiting"
          ? Boolean(item.waitingSince)
          : item.open;
      return matchesFilter && (!needle || `${item.customer} ${item.subject} ${item.preview}`.toLowerCase().includes(needle));
    });
  }, [cases, filter, query]);
  const selected = useMemo(
    () => selectVisibleSupportCase(visibleCases, selectedId),
    [selectedId, visibleCases],
  );
  if (cases.length === 0) {
    return <EmptyState className="agent-placeholder-panel" description="Connected, but no conversations returned." icon={<SaadMascot state="resting" size="compact" />} title="No Intercom conversations" tone="plain" />;
  }
  function generate() {
    if (!selected) return;
    setDrafts((current) => ({
      ...current,
      [selected.id]: { content: "", error: null, running: true, verified: false },
    }));
    void generateSupportDraft(selected, (draft) => {
      setDrafts((current) => ({ ...current, [selected.id]: draft }));
    }, recoveryPrincipal).catch((error: unknown) => {
      setDrafts((current) => ({
        ...current,
        [selected.id]: {
          content: current[selected.id]?.content ?? "",
          error: error instanceof Error ? error.message : "Company Brain could not generate a draft.",
          running: false,
          verified: current[selected.id]?.verified ?? false,
        },
      }));
    });
  }
  return (
    <div className="support-inbox-layout ui-split">
      <aside className="support-case-list ui-split-list">
        <SearchField aria-label="Search cases" className="agent-search" onChange={(event) => setQuery(event.target.value)} placeholder="Search cases" size="sm" value={query} />
        <SegmentedTabs
          className="case-filter-row"
          items={[{ id: "open", label: "Open" }, { id: "waiting", label: "Waiting" }, { id: "resolved", label: "Resolved" }]}
          label="Filter support cases"
          onChange={(id) => setFilter(id as "open" | "resolved" | "waiting")}
          size="sm"
          stretch
          value={filter}
        />
        <TileList className="case-list-scroll">
          {visibleCases.map((item, index) => {
            const status = caseStatus(item);
            const active = item.id === selected?.id;
            return (
              <Tile
                align="start"
                aria-pressed={active}
                className="support-case-row"
                data-active={active}
                description={<>
                  <span className="support-case-byline">{item.customer} · {ageFrom(item.updatedAt)} ago{item.priority === "High" ? " · High priority" : ""}</span>
                  <span className="support-case-snippet">{item.preview}</span>
                </>}
                index={index}
                key={item.id}
                onClick={() => setSelectedId(item.id)}
                selected={active}
                size="sm"
                title={item.subject}
                trailing={<Pill tone={STATUS_TONES[status] ?? "neutral"}>{status}</Pill>}
              />
            );
          })}
        </TileList>
      </aside>
      {selected ? (
        <CaseDetail draft={drafts[selected.id]} onGenerate={generate} supportCase={selected} />
      ) : (
        <EmptyState className="agent-placeholder-panel" description="Change the filter or search to see a support case." icon={<SaadMascot state="resting" size="compact" />} title="No matching conversations" tone="plain" />
      )}
    </div>
  );
}

function PlaceholderPanel({ tab }: { tab: Exclude<AgentTab, "inbox"> }) {
  const copy = {
    activity: { icon: Sparkles, title: "Agent activity", body: "Triage, searches, drafts, approvals, escalations." },
    knowledge: { icon: BookOpenCheck, title: "Knowledge gaps", body: "What the agent could not answer confidently." },
    settings: { icon: ShieldCheck, title: "Autonomy & boundaries", body: "Which topics answer automatically, which need approval." },
  }[tab];
  const Icon = copy.icon;
  return (
    <EmptyState
      actions={<button className="secondary-button" type="button">Configure view</button>}
      className="agent-placeholder-panel"
      description={copy.body}
      icon={<Icon aria-hidden="true" />}
      title={copy.title}
      tone="plain"
    />
  );
}

function SupportAgent({ inbox, onBack, recoveryPrincipal }: { inbox: InboxState; onBack: () => void; recoveryPrincipal: string }) {
  const [tab, setTab] = useState<AgentTab>("inbox");
  const metrics = inbox.data?.metrics ?? emptyMetrics;
  const connected = Boolean(inbox.data?.connected);
  const connectionCopy = inbox.loading
    ? "Checking connection"
    : connected
      ? "Connected · read-only"
      : "Connection unavailable";
  return (
    <div className="support-agent-workspace">
      <Panel as="header" className="support-agent-hero" pad="sm">
        <button aria-label="Back to agents" className="icon-button" onClick={onBack} type="button"><ArrowLeft size={17} /></button>
        <div className="agent-product-icon"><Headphones size={23} /></div>
        <div className="support-agent-identity">
          <div><h2>Customer Support</h2><Pill dot tone={connected ? "positive" : "attention"}>{connected ? "Active" : "Needs attention"}</Pill></div>
          <p>Intercom · Draft-first · Approval required</p>
        </div>
        <button className="secondary-button" type="button"><Settings2 size={15} /> Configure</button>
      </Panel>
      <StatTiles
        className="support-agent-metrics"
        items={[
          { label: "Open cases", value: metrics.openCount },
          { label: "Waiting on us", value: metrics.waitingCount, tone: metrics.waitingCount > 0 ? "attention" : "well" },
          { label: "Total conversations", value: metrics.totalCount },
          { label: "Unread", value: metrics.unreadCount, tone: metrics.unreadCount > 0 ? "accent" : "well" },
          { label: "Intercom", value: connected ? "Live" : inbox.loading ? "…" : "Down", hint: connectionCopy, tone: connected ? "positive" : "well" },
        ]}
      />
      <SegmentedTabs
        className="support-agent-tabs"
        items={tabs.map((item) => { const Icon = item.icon; return { id: item.id, label: item.label, icon: <Icon aria-hidden="true" />, count: item.id === "inbox" ? metrics.openCount : undefined }; })}
        label="Customer Support sections"
        onChange={(id) => setTab(id as AgentTab)}
        value={tab}
      />
      <Panel as="section" className="agent-detail-surface" pad="none">
        {tab === "inbox" ? (
          inbox.loading ? (
            <EmptyState className="agent-placeholder-panel" description="Loading conversations…" icon={<SaadMascot state="working" size="compact" />} title="Loading Intercom inbox" tone="plain" />
          ) : inbox.error ? (
            <EmptyState className="agent-placeholder-panel" description={inbox.error} icon={<SaadMascot state="attention" size="compact" />} title="Intercom needs attention" tone="plain" />
          ) : (
            <SupportInbox cases={inbox.data?.cases ?? []} recoveryPrincipal={recoveryPrincipal} />
          )
        ) : (
          <PlaceholderPanel tab={tab} />
        )}
      </Panel>
    </div>
  );
}

export function AgentWorkspace({ recoveryPrincipal }: { recoveryPrincipal: string }) {
  const [selectedAgent, setSelectedAgent] = useState<string | null>(null);
  const [inbox, setInbox] = useState<InboxState>({ data: null, error: null, loading: true });

  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/agents/customer-support", { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        const payload = await response.json() as SupportInboxData & { error?: string };
        if (!response.ok || !payload.connected) throw new Error(payload.error || "Intercom is unavailable.");
        setInbox({ data: payload, error: null, loading: false });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setInbox({ data: null, error: error instanceof Error ? error.message : "Intercom is unavailable.", loading: false });
      });
    return () => controller.abort();
  }, []);

  return selectedAgent === "support"
    ? <SupportAgent inbox={inbox} onBack={() => setSelectedAgent(null)} recoveryPrincipal={recoveryPrincipal} />
    : <AgentRoster inbox={inbox} onOpen={() => setSelectedAgent("support")} />;
}
