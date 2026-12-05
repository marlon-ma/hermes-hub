"use client";

import { Check, EyeOff, LoaderCircle, ShieldAlert, X } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { privacyRequestStatus } from "@/lib/hermes/manage-views";
import { EmptyState, KeyValueList, Note, Pill, StatTiles } from "@/components/ui";
import styles from "./manage-workspace.module.css";

export type PrivacyAccessRequest = {
  id: string;
  workspace_mode: "company" | "personal";
  requested_scopes: string[];
  reason: string;
  ticket_reference: string | null;
  status: "pending" | "approved" | "denied" | "revoked" | "expired";
  expires_at: string;
  created_at: string;
};

export function PrivacyAccessList({ initialRequests, preview = false }: { initialRequests: PrivacyAccessRequest[]; preview?: boolean }) {
  const [requests, setRequests] = useState(initialRequests);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [view, setView] = useState("pending");
  const [now, setNow] = useState(Date.now);
  const mutation = useRef(false);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(timer); }, []);

  async function decide(id: string, decision: "approved" | "denied" | "revoked") {
    if (mutation.current) return;
    mutation.current = true;
    setPending(id);
    setError(null);
    setNotice(null);
    try {
      if (!preview) {
        const response = await fetch(`/api/privacy-access-requests/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ decision }) });
        const payload = await response.json().catch(() => null) as { error?: string; request?: { status?: string } } | null;
        if (!response.ok || payload?.request?.status !== decision) throw new Error(payload?.error ?? "Privacy decision could not be saved. Please retry.");
      }
      setRequests((current) => current.map((item) => item.id === id ? { ...item, status: decision } : item));
      setNotice(`${preview ? "Preview only: " : ""}${decision === "approved" ? "Temporary access approved. You can revoke it in Active access." : decision === "denied" ? "Access request declined." : "Access revoked."}`);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Privacy decision could not be saved. Please retry."); }
    finally { mutation.current = false; setPending(null); }
  }

  const groups = [{id:"pending",label:"Requests"},{id:"approved",label:"Active access"},{id:"history",label:"History"}];
  const matches = (item: PrivacyAccessRequest, filter: string) => { const status = privacyRequestStatus(item, now); return filter === "history" ? status !== "pending" && status !== "approved" : status === filter; };
  const visible = requests.filter((item) => matches(item, view));
  const pendingCount = requests.filter((item) => matches(item, "pending")).length;
  const statusTone = (status: string) => (status === "pending" ? "attention" : status === "approved" ? "positive" : "neutral");
  return <div className={styles.stack}>
    <StatTiles items={[
      { label: "Requests to review", value: pendingCount, tone: pendingCount > 0 ? "attention" : "well" },
      { label: "Active temporary grants", value: requests.filter((item) => matches(item, "approved")).length },
    ]} />
    <div className={styles.filters} role="group" aria-label="Access request views">{groups.map((group) => <button key={group.id} type="button" aria-pressed={view === group.id} onClick={() => setView(group.id)}>{group.label}<em>{requests.filter((item) => matches(item,group.id)).length}</em></button>)}</div>
    {error ? <Note tone="attention" role="alert">{error}</Note> : null}
    {notice ? <Note tone="positive" role="status">{notice}</Note> : null}
    {preview ? <p className={styles.resultCount} style={{ margin: 0 }}>Preview workspace · decisions here do not grant real access.</p> : null}
    {!visible.length ? (
      <EmptyState
        icon={<EyeOff size={20} />}
        title={view === "pending" ? "No access requests" : view === "approved" ? "No one has temporary access" : "No past requests"}
        description={view === "pending" ? "Your private workspace stays closed by default. Requests will include a reason, scope, and expiry for you to review." : "Temporary access and your decisions are recorded here."}
      />
    ) : visible.map((item, index) => {
      const status = privacyRequestStatus(item, now);
      return <article className={`${styles.accessCard} ui-rise`} key={item.id} style={{ "--i": index } as CSSProperties}><span className={styles.feedIcon}><ShieldAlert size={19} /></span><div>
        <div className={styles.accessHead}><h2>{item.workspace_mode === "personal" ? "Personal workspace" : "Company workspace"} access</h2><Pill tone={statusTone(status)} dot size="lg">{status === "approved" ? "Active" : status === "pending" ? "Awaiting your decision" : status}</Pill></div>
        <p>{item.reason}</p>
        <div className={styles.accessScopes}>{item.requested_scopes.map((scope) => <Pill key={scope} mono>{scope.replaceAll("_", " ")}</Pill>)}</div>
        <KeyValueList className={styles.accessFacts} items={[
          { key: "Expires", value: new Date(item.expires_at).toLocaleString() },
          { key: "Reference", value: item.ticket_reference || "No ticket provided" },
        ]} />
        <footer>{pending === item.id ? <span className="small" role="status"><LoaderCircle size={14} className="spin" /> Saving decision…</span> : null}{status === "pending" ? <><button className="secondary-button" disabled={pending !== null} type="button" onClick={() => void decide(item.id,"denied")}><X size={15} /> Decline</button><button className="primary-button" disabled={pending !== null} type="button" onClick={() => void decide(item.id,"approved")}><Check size={15} /> Approve temporarily</button></> : status === "approved" ? <button className="secondary-button" disabled={pending !== null} type="button" onClick={() => void decide(item.id,"revoked")}><X size={15} /> Revoke access</button> : null}</footer>
      </div></article>;
    })}
  </div>;
}
