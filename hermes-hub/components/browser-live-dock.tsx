"use client";

import { Globe2 } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { BrowserSessionPanel } from "@/components/browser-session-panel";
import { BROWSER_ACTIVE_STATES, browserState, correlatedBrowserSession, scopedBrowserSessions } from "@/lib/browser-experience";
import type { BrowserControlData } from "@/lib/hermes/browser-control";

/** Auto-select only when an action in this chat proves the association. */
export function BrowserLiveDock({ agentId, actionIds, onContinue }: {
  agentId?: string; actionIds: string[]; onContinue: (draft: string) => void;
}) {
  const uid = useId();
  const [data, setData] = useState<BrowserControlData | null>(null);
  const [selectedId, setSelectedId] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [stale, setStale] = useState(false);
  const [checkedAt, setCheckedAt] = useState<string | null>(null);
  const inFlight = useRef(false);
  const alive = useRef(true);
  const refresh = useCallback(async () => {
    if (document.visibilityState === "hidden" || inFlight.current) return;
    inFlight.current = true;
    try {
      const response = await fetch(`/api/browser/sessions?active=true${agentId ? `&agent=${encodeURIComponent(agentId)}` : ""}`, { cache: "no-store" });
      if (!response.ok) throw new Error("Unavailable");
      const payload = await response.json() as BrowserControlData;
      if (alive.current) { setData(payload); setStale(false); setCheckedAt(new Date().toLocaleTimeString()); }
    } catch { if (alive.current) setStale(true); }
    finally { inFlight.current = false; }
  }, [agentId]);
  useEffect(() => {
    alive.current = true;
    const initial = setTimeout(() => void refresh(), 0);
    const interval = setInterval(() => void refresh(), 4000);
    document.addEventListener("visibilitychange", refresh);
    return () => { alive.current = false; clearTimeout(initial); clearInterval(interval); document.removeEventListener("visibilitychange", refresh); };
  }, [refresh]);
  const sessions = scopedBrowserSessions(data?.sessions ?? [], agentId ?? null).filter(s => BROWSER_ACTIVE_STATES.has(s.status));
  const correlated = correlatedBrowserSession(sessions, actionIds);
  const session = sessions.find(s => s.id === selectedId) ?? correlated;
  if (!sessions.length && !stale) return null;
  return <aside className="browser-chat-panel" aria-label="Browser activity for this agent">
    <div className="browser-chat-panel-header"><Globe2 aria-hidden="true" size={16} /><strong>{stale ? "Browser updates interrupted" : session ? browserState(session.status).label : `${sessions.length} open browser${sessions.length === 1 ? "" : "s"} for this agent`}</strong><button type="button" className="text-button" aria-expanded={expanded} aria-controls={`${uid}-content`} onClick={() => setExpanded(!expanded)}>{expanded ? "Minimize" : session ? "Watch / take control" : "Choose browser"}</button></div>
    {expanded ? <div id={`${uid}-content`} className="browser-chat-panel-body">
      {stale ? <p role="status">Showing the last known state{checkedAt ? ` from ${checkedAt}` : ""}. <button className="text-button" type="button" onClick={() => void refresh()}>Reconnect updates</button></p> : null}
      {!correlated || sessions.length > 1 ? <label className="browser-session-picker" htmlFor={`${uid}-session`}>Open browsers for this agent — may belong to another conversation<select id={`${uid}-session`} value={session?.id ?? ""} onChange={event => setSelectedId(event.target.value)}><option value="">Choose a browser to inspect</option>{sessions.map(s => <option value={s.id} key={s.id}>{s.domain} · {s.action}</option>)}</select></label> : <p className="ui-field-help">Linked by browser activity in this conversation.</p>}
      {session ? <><h3>{session.action}</h3><BrowserSessionPanel key={session.id} session={session} profile={data?.profiles.find(p => p.id === session.profileId)} onRefresh={refresh} onContinue={onContinue} defaultOpen /></> : <p>Select a browser above to watch or take control.</p>}
      <Link className="text-button" href="/browser">All browser sessions and saved logins →</Link>
    </div> : null}
  </aside>;
}
