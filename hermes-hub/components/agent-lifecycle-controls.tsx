"use client";

import { CircleSlash, Loader2, Pause, Play, RotateCcw, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import type { LifecycleAction } from "@/lib/hermes/lifecycle-control";

/**
 * Start, stop, retire, restore, and delete an agent from its own page.
 *
 * Pause and resume are reversible and fire immediately. Retire (archive)
 * stops scheduled work, archives the board, and takes the agent out of the
 * directory — its profile, memory, and history stay in the runtime, so it can
 * be restored. Delete is the permanent step and only exists once the agent is
 * retired: it removes the profile from the runtime (config, keys, memories,
 * sessions, skills, cron) and the agent's Hub records. Both destructive steps
 * ask first; delete asks for the agent's name.
 */
export function AgentLifecycleControls({
  agentId,
  agentName,
  status,
}: {
  agentId: string;
  /** Typed back to confirm a permanent delete. */
  agentName?: string;
  /** The installation status, so the control shows the action you can take. */
  status: string;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [busy, setBusy] = useState<LifecycleAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<"archive" | "delete" | null>(null);
  const [typedName, setTypedName] = useState("");

  const paused = status === "paused";
  const archived = status === "archived";

  async function run(action: LifecycleAction) {
    if (busy) return;
    setBusy(action);
    setError(null);
    try {
      const response = await fetch(`/api/agents/${agentId}/lifecycle`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action }),
      });
      if (!response.ok) {
        const data = (await response.json().catch(() => ({}))) as { error?: string };
        setError(data.error ?? "That didn't go through. Try again.");
        return;
      }
      setConfirm(null);
      setTypedName("");
      // Retiring or deleting removes the agent from the directory; go back
      // there rather than leaving the person on a page for an agent that is
      // gone.
      if (action === "archive" || action === "delete") {
        router.push(action === "delete" ? "/agents" : "/agents?scope=retired");
        router.refresh();
        return;
      }
      startTransition(() => router.refresh());
    } catch {
      setError("That didn't go through. Try again.");
    } finally {
      setBusy(null);
    }
  }

  const working = busy !== null || pending;
  const expectedName = (agentName ?? "").trim();
  const deleteArmed = !expectedName || typedName.trim().toLowerCase() === expectedName.toLowerCase();

  return (
    <div className="agent-lifecycle-controls">
      {error ? <span className="inline-error agent-lifecycle-error" role="alert">{error}</span> : null}
      {confirm === "archive" ? (
        <>
          <span className="agent-lifecycle-confirm">Retire this agent?</span>
          <button className="soft-button" disabled={working} onClick={() => setConfirm(null)} type="button">
            Keep it
          </button>
          <button className="soft-button agent-lifecycle-danger" disabled={working} onClick={() => run("archive")} type="button">
            {busy === "archive" ? <Loader2 className="spin" size={14} /> : <CircleSlash size={14} />}
            Retire
          </button>
        </>
      ) : confirm === "delete" ? (
        <>
          <span className="agent-lifecycle-confirm">
            {expectedName ? `Type “${expectedName}” to delete it and everything it learned.` : "Delete this agent and everything it learned?"}
          </span>
          {expectedName ? (
            <input
              aria-label="Agent name to confirm deletion"
              autoComplete="off"
              className="agent-lifecycle-confirm-input"
              disabled={working}
              onChange={(event) => setTypedName(event.target.value)}
              placeholder={expectedName}
              type="text"
              value={typedName}
            />
          ) : null}
          <button className="soft-button" disabled={working} onClick={() => { setConfirm(null); setTypedName(""); }} type="button">
            Keep it
          </button>
          <button className="soft-button agent-lifecycle-danger" disabled={working || !deleteArmed} onClick={() => run("delete")} type="button">
            {busy === "delete" ? <Loader2 className="spin" size={14} /> : <Trash2 size={14} />}
            Delete permanently
          </button>
        </>
      ) : archived ? (
        <>
          <span className="status-pill agent-lifecycle-pill">Retired</span>
          <button className="soft-button" disabled={working} onClick={() => run("resume")} type="button">
            {busy === "resume" ? <Loader2 className="spin" size={14} /> : <RotateCcw size={14} />}
            Restore
          </button>
          <button className="soft-button agent-lifecycle-danger" disabled={working} onClick={() => setConfirm("delete")} type="button">
            <Trash2 size={14} /> Delete
          </button>
        </>
      ) : (
        <>
          <button
            className="soft-button"
            disabled={working}
            onClick={() => run(paused ? "resume" : "pause")}
            type="button"
          >
            {busy === "pause" || busy === "resume"
              ? <Loader2 className="spin" size={14} />
              : paused ? <Play size={14} /> : <Pause size={14} />}
            {paused ? "Resume" : "Pause"}
          </button>
          <button className="soft-button" disabled={working} onClick={() => setConfirm("archive")} type="button">
            <CircleSlash size={14} /> Retire
          </button>
        </>
      )}
    </div>
  );
}
