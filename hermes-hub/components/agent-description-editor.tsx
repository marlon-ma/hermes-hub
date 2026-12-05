"use client";

import { Loader2, Pencil } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useEffect } from "react";
import styles from "./agent-description-editor.module.css";

export function AgentDescriptionEditor({ agentId, description }: { agentId: string; description: string }) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(description);
  const [value, setValue] = useState({ source: description, saved: description });
  const [saving, setSaving] = useState(false);
  const [projection, setProjection] = useState("pending");
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const response = await fetch(`/api/agents/${encodeURIComponent(agentId)}/description`, { cache: "no-store", signal: controller.signal });
        const result = await response.json();
        if (!controller.signal.aborted) {
          const valid = response.ok && typeof result.description === "string" && typeof result.description_hash === "string" && ["pending", "synced", "conflict"].includes(result.status);
          if (valid && result.description !== value.saved) setValue({ source: description, saved: result.description });
          setProjection(valid ? result.status : "unavailable");
        }
      } catch { if (!controller.signal.aborted) setProjection("unavailable"); }
      if (!controller.signal.aborted) timer = setTimeout(refresh, 30_000);
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [agentId, value.saved, description]);
  const [error, setError] = useState<string | null>(null);
  const count = [...draft.trim()].length;
  // A chat edit or refreshed server page may supply a newer description while
  // this client component stays mounted. Keep its display current.
  if (value.source !== description) setValue({ source: description, saved: description });
  const saved = value.source === description ? value.saved : description;

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || count > 600) return;
    setSaving(true);
    setError(null);
    try {
      const response = await fetch(`/api/agents/${encodeURIComponent(agentId)}/description`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ description: draft.trim() }),
      });
      const result = await response.json().catch(() => null) as { description?: string; error?: string } | null;
      if (!response.ok || typeof result?.description !== "string") {
        setError(result?.error ?? "The description could not be saved. Try again.");
        return;
      }
      setProjection("pending");
      setValue({ source: description, saved: result.description });
      setDraft(result.description);
      setEditing(false);
      router.refresh();
    } catch {
      setError("The description could not be saved. Try again.");
    } finally {
      setSaving(false);
    }
  }

  if (!editing) return (
    <div className={styles.description}>
      <small role="status">{projection === "synced" ? "Native description confirmed" : projection === "conflict" ? "Native description conflict · Hub text is saved" : projection === "unavailable" ? "Native confirmation unavailable · Hub text is saved" : "Native description pending sync"}</small>
      <p className={!saved.trim() ? styles.blank : undefined}>{saved.trim() || "No description yet."}</p>
      <button className="soft-button" type="button" onClick={() => { setDraft(saved); setError(null); setEditing(true); }}>
        <Pencil size={13} aria-hidden="true" /> Edit description
      </button>
    </div>
  );

  return (
    <form className={styles.editor} onSubmit={save}>
      <label htmlFor={`agent-description-${agentId}`}>Description</label>
      <textarea
        autoFocus
        id={`agent-description-${agentId}`}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        disabled={saving}
        rows={3}
        aria-describedby={`agent-description-limit-${agentId}`}
        aria-invalid={count > 600}
      />
      <div className={styles.actions}>
        <span id={`agent-description-limit-${agentId}`} className={styles.count}>{count}/600</span>
        <button className="soft-button" type="button" disabled={saving} onClick={() => { setEditing(false); setError(null); }}>Cancel</button>
        <button className="soft-button" type="submit" disabled={saving || count > 600}>
          {saving ? <Loader2 className="spin" size={13} aria-hidden="true" /> : null}{saving ? "Saving…" : "Save"}
        </button>
      </div>
      {error ? <p className="inline-error" role="alert">{error}</p> : null}
    </form>
  );
}
