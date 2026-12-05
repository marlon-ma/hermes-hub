"use client";

import { Check, Globe2, LoaderCircle, MessageSquareText, Play, Plus, Power, Save, SlidersHorizontal, UserRound, X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useMemo, useRef, useState, useTransition, type CSSProperties } from "react";
import { EmptyState, FieldStack, Note, Panel, PanelBand, Pill, SearchField, SectionHeader, SelectField, StatTiles, StatusDot, TextField, Tile, TileList, Toolbar } from "@/components/ui";
import { filterBrowserSessions } from "@/lib/hermes/manage-views";
import * as Dialog from "@radix-ui/react-dialog";
import { BrowserSessionPanel } from "@/components/browser-session-panel";
import { BrowserActionHistory } from "@/components/browser-action-history";
import { browserChatHref, normalizeBrowserDomain } from "@/lib/browser-experience";
import { browserSessionLabelError, BROWSER_SESSION_LABEL_LIMIT } from "@/lib/browser-session-label";
import type { BrowserControlData, BrowserProfile, BrowserSession } from "@/lib/hermes/browser-control";

async function responseError(response: Response) {
  const payload = await response.json().catch(() => ({})) as { error?: string };
  return payload.error ?? "The request could not be completed.";
}

const SESSION_FILTERS = [
  { id: "all", label: "Recent sessions" },
  { id: "active", label: "Active" },
  { id: "completed", label: "Closed" },
  { id: "failed", label: "Needs attention" },
];

export function BrowserWorkspace({ initialData, scopeAgentId }: { initialData: BrowserControlData; scopeAgentId?: string }) {
  const uid = useId();
  const router = useRouter();
  const [view, setView] = useState("all");
  const [query, setQuery] = useState("");
  const [setupOpen, setSetupOpen] = useState(false);
  const [setupTab, setSetupTab] = useState<"task" | "session" | "logins" | "access">("task");
  const [hasMore, setHasMore] = useState(initialData.hasMore ?? false);
  const [nextOffset, setNextOffset] = useState(initialData.nextOffset ?? 20);
  const [loadingMore, setLoadingMore] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [policyNotice, setPolicyNotice] = useState<Record<string, string>>({});
  const [profiles, setProfiles] = useState(initialData.profiles);
  const [sessions, setSessions] = useState(initialData.sessions);
  const [agents, setAgents] = useState(initialData.agents);
  const [error, setError] = useState<string | null>(initialData.message ?? null);
  const [notice, setNotice] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const mutationEpoch = useRef(0);
  const mutationPendingRef = useRef(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [refreshAttempt, setRefreshAttempt] = useState(0);
  const enabledAgents = useMemo(() => agents.filter((agent) => agent.enabled), [agents]);
  const [selectedAgentId, setSelectedAgentId] = useState(enabledAgents[0]?.id ?? "");
  const [taskDraft, setTaskDraft] = useState("");
  const [selectedProfileId, setSelectedProfileId] = useState("");
  const [sessionLabel, setSessionLabel] = useState("");
  const [sessionLabelError, setSessionLabelError] = useState<string | null>(null);
  const selectedAgent = useMemo(() => agents.find((agent) => agent.id === selectedAgentId), [agents, selectedAgentId]);
  const [policyDrafts, setPolicyDrafts] = useState<Record<string, { enabled: boolean; domains: string; level: number }>>(
    () => Object.fromEntries(agents.map((agent) => [
      agent.id,
      { enabled: agent.enabled, domains: agent.allowedDomains.join(", "), level: agent.maximumActionLevel },
    ])),
  );
  const [selectedProvider, setSelectedProvider] = useState<"agent_browser" | "steel">("steel");
  const policyDirty = (agentId: string) => {
    const agent = agents.find(a => a.id === agentId), draft = policyDrafts[agentId];
    return Boolean(agent && draft && (agent.enabled !== draft.enabled || agent.allowedDomains.join(", ") !== draft.domains || agent.maximumActionLevel !== draft.level));
  };
  const hasUnsaved = agents.some(agent => policyDirty(agent.id));
  useEffect(() => {
    if (!hasUnsaved) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [hasUnsaved]);
  function closeSetup(open: boolean) {
    if (!open && hasUnsaved && !window.confirm("Discard your unsaved browser access changes?")) return;
    if (!open) setPolicyDrafts(Object.fromEntries(agents.map(agent => [agent.id, { enabled: agent.enabled, domains: agent.allowedDomains.join(", "), level: agent.maximumActionLevel }])));
    setSetupOpen(open); setFieldError(null); setError(null); setNotice(null);
  }
  const sessionsUrl = `/api/browser/sessions${scopeAgentId ? `?agent=${encodeURIComponent(scopeAgentId)}` : ""}`;
  const hasLiveSession = useMemo(
    () => sessions.some((session) => ["awaiting_approval", "queued", "starting", "running", "paused", "takeover"].includes(session.status)),
    [sessions],
  );

  // Agents drive sessions from chat, so the list changes while this page just
  // sits open — poll fast while something is live, slowly otherwise. Policy
  // drafts stay local: overwriting them mid-edit would eat the owner's typing.
  useEffect(() => {
    let cancelled = false;
    let fetching = false;
    const refresh = async () => {
      if (document.visibilityState === "hidden" || fetching || mutationPendingRef.current) return;
      const epoch = mutationEpoch.current;
      fetching = true;
      try {
        const pages = await Promise.all(Array.from({ length: Math.max(1, Math.ceil(nextOffset / 20)) }, async (_, index) => {
          const response = await fetch(`${sessionsUrl}${scopeAgentId ? "&" : "?"}offset=${index * 20}`, { cache: "no-store" });
          if (!response.ok) throw new Error(await responseError(response));
          return await response.json() as BrowserControlData;
        }));
        const payload = pages[0];
        if (cancelled || epoch !== mutationEpoch.current) return;
        setRefreshError(null);
        setSessions([...new Map(pages.flatMap(page => page.sessions).map(session => [session.id, session])).values()]);
        setHasMore(pages.at(-1)?.hasMore ?? false);
        setProfiles(payload.profiles);
        setAgents(payload.agents);
        setPolicyDrafts(current => Object.fromEntries(payload.agents.map(agent => [agent.id, current[agent.id] ?? { enabled: agent.enabled, domains: agent.allowedDomains.join(", "), level: agent.maximumActionLevel }])));
        setSelectedAgentId(current => current || payload.agents.find(agent => agent.enabled)?.id || "");
        setLastUpdated(new Date().toLocaleTimeString());
      } catch {
        if (!cancelled) setRefreshError("Live updates are paused. Showing the last saved sessions.");
      } finally { fetching = false; }
    };
    void refresh();
    document.addEventListener("visibilitychange", refresh);
    const interval = setInterval(refresh, hasLiveSession ? 3500 : 15000);
    return () => {
      cancelled = true;
      clearInterval(interval);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [hasLiveSession, refreshAttempt, sessionsUrl, nextOffset, scopeAgentId]);

  async function loadMore() {
    if (loadingMore) return;
    setLoadingMore(true);
    try {
      const response = await fetch(`${sessionsUrl}${scopeAgentId ? "&" : "?"}offset=${nextOffset}`, { cache: "no-store" });
      if (!response.ok) throw new Error(await responseError(response));
      const data = await response.json() as BrowserControlData;
      setSessions(current => [...new Map([...current, ...data.sessions].map(s => [s.id, s])).values()]);
      setNextOffset(data.nextOffset ?? nextOffset + 20); setHasMore(data.hasMore ?? false); setRefreshError(null);
    } catch { setRefreshError("Earlier sessions could not be loaded. Try again."); }
    finally { setLoadingMore(false); }
  }
  function runMutation(action: () => Promise<void>) {
    if (mutationPendingRef.current) return;
    mutationPendingRef.current = true;
    mutationEpoch.current += 1;
    startTransition(async () => {
      try { await action(); }
      catch (cause) { setError(cause instanceof Error ? cause.message : "The request could not be completed. Please retry."); }
      finally { mutationEpoch.current += 1; mutationPendingRef.current = false; }
    });
  }

  function createProfile(formData: FormData) {
    setError(null);
    setNotice(null);
    runMutation(async () => {
      const displayName = String(formData.get("displayName") ?? "");
      const trustDomain = normalizeBrowserDomain(String(formData.get("trustDomain") ?? ""));
      if (!trustDomain) { setFieldError("Enter a sign-in website such as accounts.google.com."); return; }
      const response = await fetch("/api/browser/profiles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ displayName, trustDomain }),
      });
      if (!response.ok) return setError(await responseError(response));
      const payload = await response.json() as { profileId: string };
      const profile: BrowserProfile = { id: payload.profileId, displayName, trustDomain, provider: "steel", status: "needs_auth" };
      setProfiles((current) => [profile, ...current]); setSelectedProfileId(profile.id);
      setNotice("Saved login created. Open Manual session, select this login, then take control to sign in."); setFieldError(null);
    });
  }

  function requestSession(formData: FormData) {
    setError(null);
    setNotice(null);
    const labelError = browserSessionLabelError(sessionLabel);
    setSessionLabelError(labelError);
    if (labelError) return;
    runMutation(async () => {
      const profileId = String(formData.get("profileId") ?? "") || null;
      const domain = normalizeBrowserDomain(String(formData.get("domain") ?? ""));
      if (!domain) { setFieldError("Enter a website such as airbnb.com. Access rules like * are not a website."); return; }
      setFieldError(null);
      const action = sessionLabel.trim();
      const actionLevel = Math.min(Number(formData.get("actionLevel") ?? 0), selectedAgent?.maximumActionLevel ?? 0);
      const provider = formData.get("provider") === "steel" ? "steel" : "agent_browser";
      const response = await fetch("/api/browser/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ installationId: selectedAgentId, profileId, domain, action, actionLevel, provider, requestSharedLiveView: false }),
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({})) as { error?: string; field?: string };
        if (payload.field === "label") setSessionLabelError(payload.error ?? "Check the session label.");
        else setError(payload.error ?? "The session could not be created.");
        return;
      }
      const payload = await response.json() as { sessionId: string };
      const session: BrowserSession = {
        id: payload.sessionId,
        installationId: selectedAgentId,
        agentDefinitionId: selectedAgent?.agentDefinitionId ?? null,
        profileId,
        agentName: selectedAgent?.name ?? "Personal agent",
        domain,
        action,
        status: "queued",
        executionMode: profileId ? "persistent_profile" : "ephemeral_safe",
        provider,
        liveViewReference: null,
        createdAt: new Date().toISOString(),
        errorMessage: null,
        actions: [],
      };
      setSessions((current) => [session, ...current]); setRefreshAttempt(value => value + 1);
      setNotice("Session requested. Open this Agent’s chat to give it instructions; the session label is only a description.");
    });
  }

  function updatePolicy(agentId: string) {
    const draft = policyDrafts[agentId];
    if (!draft) return;
    setError(null);
    setNotice(null);
    runMutation(async () => {
      const domains = draft.domains.split(",").map((entry) => entry.trim()).filter(Boolean);
      const response = await fetch(`/api/browser/policies/${agentId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: draft.enabled, allowedDomains: domains, maximumActionLevel: draft.level }),
      });
      if (!response.ok) { setPolicyNotice(current => ({ ...current, [agentId]: "Not saved. Check the fields and try again." })); return setError(await responseError(response)); }
      const payload = await response.json() as { enabled: boolean; allowedDomains: string[]; maximumActionLevel: number };
      setAgents((current) => current.map((agent) => agent.id === agentId
        ? { ...agent, enabled: payload.enabled, allowedDomains: payload.allowedDomains, maximumActionLevel: payload.maximumActionLevel }
        : agent));
      setPolicyDrafts(current => ({ ...current, [agentId]: { enabled: payload.enabled, domains: payload.allowedDomains.join(", "), level: payload.maximumActionLevel } }));
      setPolicyNotice(current => ({ ...current, [agentId]: "Saved" }));
      if (payload.enabled && !selectedAgentId) setSelectedAgentId(agentId);
      setNotice(payload.enabled ? "Browser access enabled. The Agent can now open sessions on its allowed domains." : "Browser access disabled for this Agent.");
      if (!payload.enabled && selectedAgentId === agentId) {
        const next = agents.find((agent) => agent.enabled && agent.id !== agentId);
        setSelectedAgentId(next?.id ?? "");
      }
    });
  }

  const visibleSessions = filterBrowserSessions(sessions, view, query);
  const activeCount = filterBrowserSessions(sessions, "active", "").length;

  return (
    <div className="browser-control-grid ui-stack" data-gap="lg">
      {error ? <Note role="alert" tone="attention">{error}</Note> : null}
      {notice ? <Note icon={<Check aria-hidden="true" size={15} />} role="status" tone="positive">{notice}</Note> : null}

      <StatTiles
        items={[
          { label: "Open in this list", tone: activeCount > 0 ? "accent" : undefined, value: activeCount },
          { label: "Saved logins ready", value: profiles.filter((profile) => profile.status === "ready").length },
          { label: "Agents with browser access", value: enabledAgents.length },
        ]}
      />

      <div className="browser-workspace-intro">
        <div><h2>Give your agent a task. Follow along here.</h2><p>Research a website, work with a signed-in account, or take control whenever you need to.</p></div>
        <button className="primary-button" type="button" onClick={() => { setSetupTab("task"); setSetupOpen(true); }}><MessageSquareText aria-hidden="true" size={16} />Start a browser task</button>
      </div>
      <Toolbar className="browser-toolbar">
        <div aria-label="Browser session filters" className="workspace-filters">{SESSION_FILTERS.map(filter => <button aria-pressed={view === filter.id} key={filter.id} onClick={() => setView(filter.id)} type="button">{filter.label}</button>)}</div>
        <span className="ui-toolbar-spacer" />
        <button className="soft-button" type="button" onClick={() => { setSetupTab("logins"); setSetupOpen(true); }}><UserRound aria-hidden="true" size={15} />Saved logins</button>
        <button className="soft-button" type="button" onClick={() => { setSetupTab("access"); setSetupOpen(true); }}><SlidersHorizontal aria-hidden="true" size={15} />Browser access</button>
      </Toolbar>

      <Panel as="section" className="browser-session-panel" pad="none">
        <PanelBand
          actions={<Pill dot tone={refreshError ? "attention" : "positive"}>{refreshError ? "Updates paused" : "Updates automatically"}</Pill>}
          hint={lastUpdated ? `Last checked ${lastUpdated}` : "Recent history"}
          title="Your browser sessions"
          titleAs="h2"
        />
        <div className="browser-session-body ui-stack">
          {refreshError ? (
            <Note role="status" tone="attention">
              {refreshError} <button className="soft-button" onClick={() => setRefreshAttempt((value) => value + 1)} type="button">Retry updates</button>
            </Note>
          ) : null}
          <SearchField
            aria-label="Search browser sessions"
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search sessions, sites, or agents…"
            value={query}
          />
          {visibleSessions.length ? (
            <TileList className="browser-session-list" gap="lg" well>
              {visibleSessions.map((session, index) => <article className="browser-session" key={session.id} style={{ "--i": Math.min(index, 10) } as CSSProperties}>
                <div className="browser-session-heading"><Globe2 aria-hidden="true" size={20} /><div><h3>{session.action}</h3><p>{session.agentName} · {session.domain}</p><p className="browser-session-meta">{session.provider === "agent_browser" ? "Your Chrome" : session.profileId ? "Cloud browser · saved login" : "Cloud browser · temporary login"}<span> · </span><time dateTime={session.createdAt}>{new Date(session.createdAt).toLocaleString()}</time></p></div></div>
                <BrowserSessionPanel session={session} profile={profiles.find(p => p.id === session.profileId)} onRefresh={() => setRefreshAttempt(value => value + 1)} />
                <BrowserActionHistory session={session} />
              </article>)}
            </TileList>
          ) : (
            <EmptyState
              actions={sessions.length && view !== "active"
                ? <button className="secondary-button" type="button" onClick={() => { setView("all"); setQuery(""); }}>Show all sessions</button>
                : <button className="primary-button" type="button" onClick={() => { setSetupTab("task"); setSetupOpen(true); }}>Start a browser task</button>}
              description={view === "active" && !query ? "Ask your agent to browse a website. When it starts, you can watch and take control here." : sessions.length ? "Search applies to loaded sessions. Try another phrase or load earlier sessions below." : "Ask your agent to research a page or work in a browser. Follow the session here as it happens."}
              icon={<Globe2 aria-hidden="true" size={22} />}
              title={view === "active" && !query ? "No open browsers in this list" : sessions.length ? "No matching sessions" : "Your agent’s window to the web"}
              titleAs="h2"
            />
          )}
          <div className="browser-history-footer"><span>{sessions.length} recent sessions loaded · search and filters apply to this list</span>{hasMore ? <button className="soft-button" type="button" disabled={loadingMore} onClick={() => void loadMore()}>{loadingMore ? "Loading…" : "Load earlier sessions"}</button> : <span>End of loaded history</span>}</div>
        </div>
      </Panel>

      <Dialog.Root open={setupOpen} onOpenChange={closeSetup}><Dialog.Portal><Dialog.Overlay className="dialog-overlay" /><Dialog.Content className="dialog-content browser-setup-dialog" onClickCapture={event => {
        if (hasUnsaved && event.target instanceof Element && event.target.closest("a[href]") && !window.confirm("Leave without saving your browser access changes?")) { event.preventDefault(); event.stopPropagation(); }
      }}>
        <header className="browser-dialog-header"><div><Dialog.Title>{setupTab === "task" ? "Start with a task" : setupTab === "session" ? "Open a browser manually" : setupTab === "logins" ? "Saved logins" : "Browser access"}</Dialog.Title><Dialog.Description>{setupTab === "task" ? "Choose an agent, then describe what you want in chat. Your agent opens the browser when needed." : "Manage the browser without leaving your workspace."}</Dialog.Description></div><Dialog.Close asChild><button type="button" aria-label="Close browser setup" className="icon-button"><X aria-hidden="true" size={20} /></button></Dialog.Close></header>
        <div className="browser-setup-tabs" aria-label="Browser setup sections">{([['task', 'Start a task'], ['logins', 'Saved logins'], ['access', 'Access settings']] as const).map(([id, label]) => <button className="soft-button" aria-pressed={setupTab === id} key={id} type="button" onClick={() => { setSetupTab(id); setFieldError(null); }}>{label}</button>)}</div>
        <div className="browser-advanced-body ui-stack" data-gap="lg">
          {error ? <Note role="alert" tone="attention">{error}</Note> : null}{notice ? <Note role="status" tone="positive">{notice}</Note> : null}
          {setupTab === "task" ? <section className="browser-task-start"><FieldStack htmlFor={`${uid}-task-agent`} label="Who should browse?"><SelectField id={`${uid}-task-agent`} value={selectedAgentId} onChange={event => setSelectedAgentId(event.target.value)}><option value="" disabled>Select an agent</option>{enabledAgents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}</SelectField></FieldStack><FieldStack htmlFor={`${uid}-task-draft`} label="What would you like done?"><textarea id={`${uid}-task-draft`} className="browser-task-input" name="browserTask" maxLength={500} value={taskDraft} onChange={event => setTaskDraft(event.target.value)} placeholder="Search Airbnb for a stay in Tokyo, or find a desk lamp at Target…" rows={4} /></FieldStack><p>Name a website and describe what you need. No web address required. Your task opens in a new chat for you to review and send.</p>{selectedAgentId ? <button className="primary-button" type="button" onClick={() => { if (hasUnsaved && !window.confirm("Leave without saving your browser access changes?")) return; setSetupOpen(false); router.push(`${browserChatHref(selectedAgent?.agentDefinitionId ?? null)}?browserTask=${crypto.randomUUID()}&prefill=${encodeURIComponent(taskDraft.trim())}`); }}>Continue in {selectedAgent?.name} chat →</button> : <Note tone="attention">No agent has browser access yet. <button type="button" className="text-button" onClick={() => setSetupTab("access")}>Set up browser access</button></Note>}<div className="browser-signin-guide"><strong>Need to sign in?</strong><p>When the browser opens, choose “Take control / sign in”. For a login you want to reuse, create a Saved login and select it in a Manual session first.</p></div><details><summary>Advanced options</summary><p>To open a specific page yourself before asking the agent, you can start a browser manually.</p><button className="soft-button" type="button" onClick={() => setSetupTab("session")}>Open a browser manually</button></details></section> : null}
          <div className="browser-setup-grid" hidden={setupTab !== "logins" && setupTab !== "session"}>

            <Panel hidden={setupTab !== "logins"} action={createProfile} as="form" className="browser-form-card" pad="md" tone="soft">
              <header className="browser-form-head">
                <span className="browser-card-icon"><UserRound aria-hidden="true" size={19} /></span>
                <div><h2 className="ui-section-title">Keep a website login</h2><p className="ui-section-hint">For the cloud browser. Sign in yourself; future sessions can reuse this saved login.</p></div>
              </header>
              <FieldStack htmlFor={`${uid}-profile-name`} label="Login name">
                <TextField id={`${uid}-profile-name`} maxLength={80} name="displayName" placeholder="Work Google account…" required />
              </FieldStack>
              <FieldStack htmlFor={`${uid}-profile-domain`} label="Sign-in website">
                <TextField id={`${uid}-profile-domain`} maxLength={255} name="trustDomain" placeholder="accounts.google.com" autoComplete="off" spellCheck={false} required />
                {fieldError ? <p role="alert">{fieldError}</p> : null}
              </FieldStack>
              <div><button className="soft-button" disabled={isPending} type="submit"><Plus aria-hidden="true" size={15} /> Create saved login</button></div>
              <TileList className="browser-profile-list">
                {profiles.map((profile) => {

                  const ready = profile.status === "ready";
                  return (
                    <Tile
                      description={`${profile.trustDomain} · ${ready ? "Marked ready" : profile.status === "revoked" ? "Disconnected" : "Sign-in needed"}`}
                      key={profile.id}
                      leading={<StatusDot tone={ready ? "positive" : "attention"} />}
                      leadingTone="bare"
                      raised
                      size="sm"
                      static
                      title={profile.displayName}
                      trailing={profile.status === "needs_auth" ? <button className="text-button" type="button" onClick={() => { setSelectedProfileId(profile.id); setSetupTab("session"); }}>Open session to sign in</button> : undefined}
                    />
                  );
                })}
                {!profiles.length ? <p className="ui-field-help">No saved logins yet. You can browse public websites without one.</p> : null}
              </TileList>
            </Panel>

            <Panel hidden={setupTab !== "session"} onSubmit={(event) => { event.preventDefault(); requestSession(new FormData(event.currentTarget)); }} as="form" className="browser-form-card" pad="md" tone="soft">
              <header className="browser-form-head">
                <span className="browser-card-icon"><Globe2 aria-hidden="true" size={19} /></span>
                <div><h2 className="ui-section-title">Create a browser session</h2><p className="ui-section-hint">Choose an Agent and browser. This only opens a browser. Give the agent its task in chat after the session is ready.</p></div>
              </header>
              <FieldStack htmlFor={`${uid}-agent`} label="Agent">
                <SelectField id={`${uid}-agent`} onChange={(event) => setSelectedAgentId(event.target.value)} required value={selectedAgentId}>
                  <option disabled value="">Select an Agent with browser access</option>
                  {enabledAgents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
                </SelectField>
              </FieldStack>
              {selectedProvider === "steel" ? (
                <FieldStack htmlFor={`${uid}-identity`} label="Login for this session">
                  <SelectField id={`${uid}-identity`} name="profileId" value={selectedProfileId} onChange={event => setSelectedProfileId(event.target.value)}>
                    <option value="">Temporary · do not keep login</option>
                    {profiles.filter((profile) => profile.status !== "revoked").map((profile) => <option key={profile.id} value={profile.id}>{profile.displayName}</option>)}
                  </SelectField>
                </FieldStack>
              ) : null}
              <FieldStack help={`Allowed: ${selectedAgent?.allowedDomains.join(", ") || "No domains configured"}`} htmlFor={`${uid}-domain`} label="Website">
                <TextField defaultValue={selectedAgent?.allowedDomains.find(domain => !domain.includes("*")) ?? ""} id={`${uid}-domain`} key={selectedAgentId} name="domain" placeholder="https://notion.so" autoComplete="off" spellCheck={false} required aria-invalid={Boolean(fieldError)} />
                {fieldError ? <p role="alert">{fieldError}</p> : null}
              </FieldStack>
              <FieldStack htmlFor={`${uid}-task`} label="Session label" help={`${sessionLabel.length}/${BROWSER_SESSION_LABEL_LIMIT} characters · A description, not an instruction.`}>
                <TextField aria-describedby={sessionLabelError ? `${uid}-label-error` : undefined} aria-invalid={Boolean(sessionLabelError)} id={`${uid}-task`} name="action" onChange={(event) => { setSessionLabel(event.target.value); setSessionLabelError(null); }} placeholder="Customer research" required value={sessionLabel} />
                {sessionLabelError ? <p id={`${uid}-label-error`} role="alert">{sessionLabelError}</p> : null}
              </FieldStack>
              <FieldStack htmlFor={`${uid}-level`} label="What may this session do?">
                <SelectField key={selectedAgentId} defaultValue={String(selectedAgent?.maximumActionLevel ?? 0)} id={`${uid}-level`} name="actionLevel">
                  <option disabled={(selectedAgent?.maximumActionLevel ?? 0) < 0} value="0">Read and inspect</option>
                  <option disabled={(selectedAgent?.maximumActionLevel ?? 0) < 1} value="1">Navigate and read</option>
                  <option disabled={(selectedAgent?.maximumActionLevel ?? 0) < 2} value="2">Fill forms / click</option>
                  <option disabled={(selectedAgent?.maximumActionLevel ?? 0) < 3} value="3">Browse and interact</option>
                </SelectField>
              </FieldStack>
              <FieldStack htmlFor={`${uid}-provider`} label="Browser">
                <SelectField id={`${uid}-provider`} name="provider" onChange={(event) => setSelectedProvider(event.target.value as "agent_browser" | "steel")} value={selectedProvider}>
                  <option value="steel">Cloud browser · ready to use</option>
                  <option value="agent_browser">Your Chrome · requires a local connection</option>
                </SelectField>
              </FieldStack>
              <div><button className="primary-button" disabled={isPending || !selectedAgentId} type="submit"><Play aria-hidden="true" size={15} /> Open browser session</button></div>
              {selectedAgentId ? <Link className="text-button" href={browserChatHref(selectedAgent?.agentDefinitionId ?? null)}>Open {selectedAgent?.name ?? "Agent"} chat</Link> : null}
            </Panel>
          </div>

          <section hidden={setupTab !== "access"} className="browser-policy-panel">
            <SectionHeader
              eyebrow="Per-agent policy"
              hint="Changes take effect after Save changes. A * rule allows all websites; it is not a website address."
              title="Browser access"
            />
            <div className="browser-policy-list ui-stack" data-gap="sm">
              {agents.map((agent) => {
                const draft = policyDrafts[agent.id];
                if (!draft) return null;
                return (
                  <div className="browser-policy-row" key={agent.id}>
                    <div className="browser-policy-name">
                      <StatusDot tone={draft.enabled ? "positive" : "muted"} />
                      <strong>{agent.name}</strong>
                    </div>
                    <label className="ui-switch browser-policy-toggle">
                      <input
                        aria-label={`Browser access for ${agent.name}`}
                        checked={draft.enabled}
                        disabled={isPending}
                        onChange={(event) => { setPolicyNotice(current => ({ ...current, [agent.id]: "" })); setPolicyDrafts((current) => ({ ...current, [agent.id]: { ...draft, enabled: event.target.checked } })); }}
                        type="checkbox"
                      />
                      <span aria-hidden="true" className="ui-switch-track" />
                      <span className="ui-switch-label"><Power aria-hidden="true" size={12} /> {draft.enabled ? "On" : "Off"}</span>
                    </label>
                    <FieldStack className="browser-policy-domains" htmlFor={`${uid}-${agent.id}-domains`} label="Allowed domains">
                      <TextField
                        disabled={isPending || !draft.enabled}
                        id={`${uid}-${agent.id}-domains`}
                        onChange={(event) => setPolicyDrafts((current) => ({ ...current, [agent.id]: { ...draft, domains: event.target.value } }))}
                        placeholder="notion.so, *.google.com"
                        size="sm"
                        value={draft.domains}
                      />
                    </FieldStack>
                    <FieldStack className="browser-policy-level" htmlFor={`${uid}-${agent.id}-level`} label="Allowed actions">
                      <SelectField
                        disabled={isPending || !draft.enabled}
                        id={`${uid}-${agent.id}-level`}
                        onChange={(event) => setPolicyDrafts((current) => ({ ...current, [agent.id]: { ...draft, level: Number(event.target.value) } }))}
                        size="sm"
                        value={draft.level}
                      >
                        <option value={0}>0 · Read only</option>
                        <option value={1}>1 · Navigate + read</option>
                        <option value={2}>2 · Fill forms / click</option>
                        <option value={3}>3 · Browse and interact</option>
                      </SelectField>
                    </FieldStack>
                    <button className="soft-button browser-policy-save" disabled={isPending || !policyDirty(agent.id)} onClick={() => updatePolicy(agent.id)} type="button">
                      <Save aria-hidden="true" size={14} /> {isPending ? "Saving…" : "Save changes"}
                    </button>
                    <span className="browser-policy-feedback" role="status">{policyDirty(agent.id) ? "Unsaved changes" : policyNotice[agent.id] ?? "Saved"}</span>
                  </div>
                );
              })}
              {!agents.length ? <p className="ui-field-help">No Agent policies yet. Agents built with browser access will appear here.</p> : null}
            </div>
          </section>
          {isPending ? <p className="browser-pending" role="status"><LoaderCircle aria-hidden="true" size={15} className="spin" />Saving your request…</p> : null}
        </div>
      </Dialog.Content></Dialog.Portal></Dialog.Root>
    </div>
  );
}
