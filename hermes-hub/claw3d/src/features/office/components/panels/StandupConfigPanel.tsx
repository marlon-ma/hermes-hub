"use client";

import { useCallback, useEffect, useState } from "react";

import type { AgentState } from "@/features/agents/state/store";
import type { OfficeStandupController } from "@/features/office/hooks/useOfficeStandupController";

/**
 * Standup schedule + manual notes board. Jira credentials (base URL, email,
 * API token, project key, JQL) are deliberately not configurable here any
 * more — they live in the hub's Connections page, outside the office iframe.
 * The hub-bridge postMessage union has no navigation message for /connections
 * yet, so the panel shows a plain hint line instead of a link.
 */
export function StandupConfigPanel({
  agents,
  standup,
}: {
  agents: AgentState[];
  standup: OfficeStandupController;
}) {
  const [error, setError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [standupAgentId, setStandupAgentId] = useState("");
  const [standupCronExpr, setStandupCronExpr] = useState("0 9 * * 1-5");
  const [standupTimezone, setStandupTimezone] = useState("UTC");
  const [standupSpeakerSeconds, setStandupSpeakerSeconds] = useState("8");
  const [standupAutoOpenBoard, setStandupAutoOpenBoard] = useState(true);
  const [standupScheduleEnabled, setStandupScheduleEnabled] = useState(false);
  const [manualTask, setManualTask] = useState("");
  const [manualBlockers, setManualBlockers] = useState("");
  const [manualNote, setManualNote] = useState("");
  const [manualJiraAssignee, setManualJiraAssignee] = useState("");

  useEffect(() => {
    if (!standup.config) return;
    setStandupScheduleEnabled(standup.config.schedule.enabled);
    setStandupCronExpr(standup.config.schedule.cronExpr);
    setStandupTimezone(standup.config.schedule.timezone);
    setStandupSpeakerSeconds(String(standup.config.schedule.speakerSeconds));
    setStandupAutoOpenBoard(standup.config.schedule.autoOpenBoard);
  }, [standup.config]);

  useEffect(() => {
    if (standupAgentId || agents.length === 0) return;
    setStandupAgentId(agents[0]?.agentId ?? "");
  }, [agents, standupAgentId]);

  useEffect(() => {
    if (!standup.config || !standupAgentId) return;
    const manual = standup.config.manualByAgentId[standupAgentId];
    setManualTask(manual?.currentTask ?? "");
    setManualBlockers(manual?.blockers ?? "");
    setManualNote(manual?.note ?? "");
    setManualJiraAssignee(manual?.jiraAssignee ?? "");
  }, [standup.config, standupAgentId]);

  const handleSaveStandupConfig = useCallback(async () => {
    setError(null);
    setActionMessage(null);
    try {
      await standup.saveConfig({
        schedule: {
          enabled: standupScheduleEnabled,
          cronExpr: standupCronExpr.trim() || "0 9 * * 1-5",
          timezone: standupTimezone.trim() || "UTC",
          speakerSeconds: Number(standupSpeakerSeconds) || 8,
          autoOpenBoard: standupAutoOpenBoard,
        },
      });
      setActionMessage("Standup settings saved.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save standup settings.");
    }
  }, [
    standup,
    standupAutoOpenBoard,
    standupCronExpr,
    standupScheduleEnabled,
    standupSpeakerSeconds,
    standupTimezone,
  ]);

  const handleSaveManualNotes = useCallback(async () => {
    if (!standupAgentId) {
      setError("Pick an agent before saving standup notes.");
      return;
    }
    setError(null);
    setActionMessage(null);
    try {
      await standup.updateManualEntry(standupAgentId, {
        jiraAssignee: manualJiraAssignee.trim() || null,
        currentTask: manualTask.trim(),
        blockers: manualBlockers.trim(),
        note: manualNote.trim(),
      });
      setActionMessage("Standup notes saved.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save standup notes.");
    }
  }, [
    manualBlockers,
    manualJiraAssignee,
    manualNote,
    manualTask,
    standup,
    standupAgentId,
  ]);

  return (
    <div className="px-4 py-3">
      <div className="rounded border border-emerald-500/15 bg-emerald-500/[0.05] px-3 py-3">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="font-mono text-[10px] uppercase tracking-[0.16em] text-emerald-200/85">
              Automated Standup
            </div>
            <div className="mt-1 font-mono text-[11px] leading-5 text-white/50">
              Configure the daily meeting and the manual notes board.
            </div>
          </div>
          <button
            type="button"
            onClick={() => void standup.startMeeting("manual")}
            className="rounded border border-emerald-500/25 bg-emerald-500/10 px-2 py-1 font-mono text-[10px] uppercase tracking-[0.16em] text-emerald-100 transition-colors hover:border-emerald-400/50 hover:text-white"
          >
            Start now
          </button>
        </div>

        {error ? <div className="mt-2 font-mono text-[11px] text-rose-300">{error}</div> : null}
        {actionMessage ? (
          <div className="mt-2 font-mono text-[11px] text-emerald-300">{actionMessage}</div>
        ) : null}

        <div className="mt-3 grid gap-3">
          <label className="flex items-center gap-2 font-mono text-[11px] text-white/75">
            <input
              type="checkbox"
              checked={standupScheduleEnabled}
              onChange={(event) => setStandupScheduleEnabled(event.target.checked)}
            />
            Enable scheduled standup.
          </label>

          <label className="flex flex-col gap-1">
            <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-white/35">
              Cron expression
            </span>
            <input
              value={standupCronExpr}
              onChange={(event) => setStandupCronExpr(event.target.value)}
              className="rounded border border-white/10 bg-black/50 px-2 py-2 font-mono text-[11px] text-white/80 outline-none"
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-white/35">
              Timezone
            </span>
            <input
              value={standupTimezone}
              onChange={(event) => setStandupTimezone(event.target.value)}
              className="rounded border border-white/10 bg-black/50 px-2 py-2 font-mono text-[11px] text-white/80 outline-none"
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-white/35">
              Seconds per speaker
            </span>
            <input
              value={standupSpeakerSeconds}
              onChange={(event) => setStandupSpeakerSeconds(event.target.value)}
              className="rounded border border-white/10 bg-black/50 px-2 py-2 font-mono text-[11px] text-white/80 outline-none"
            />
          </label>

          <label className="flex items-center gap-2 font-mono text-[11px] text-white/75">
            <input
              type="checkbox"
              checked={standupAutoOpenBoard}
              onChange={(event) => setStandupAutoOpenBoard(event.target.checked)}
            />
            Auto-open the standup board when a meeting starts.
          </label>

          <div className="rounded border border-white/10 bg-white/[0.03] px-3 py-2">
            <div className="font-mono text-[10px] uppercase tracking-[0.16em] text-white/35">
              Jira source
            </div>
            <div className="mt-1 font-mono text-[11px] leading-5 text-white/50">
              Connect Jira in Stack → Connections to pull standup issues. Open /connections in
              the hub — Jira credentials are no longer stored in the office.
            </div>
          </div>

          <button
            type="button"
            onClick={() => void handleSaveStandupConfig()}
            disabled={standup.saving}
            className="rounded border border-emerald-500/25 bg-emerald-500/10 px-3 py-2 font-mono text-[10px] uppercase tracking-[0.18em] text-emerald-100 transition-colors hover:border-emerald-400/50 hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
          >
            {standup.saving ? "Saving standup settings" : "Save standup settings"}
          </button>
        </div>

        <div className="mt-4 border-t border-white/10 pt-4">
          <div className="font-mono text-[10px] uppercase tracking-[0.16em] text-white/35">
            Manual board input
          </div>
          <div className="mt-3 grid gap-3">
            <label className="flex flex-col gap-1">
              <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-white/35">
                Agent
              </span>
              <select
                value={standupAgentId}
                onChange={(event) => setStandupAgentId(event.target.value)}
                className="rounded border border-white/10 bg-black/50 px-2 py-2 font-mono text-[11px] text-white/80 outline-none"
              >
                <option value="">Select an agent</option>
                {agents.map((agent) => (
                  <option key={agent.agentId} value={agent.agentId}>
                    {agent.name || agent.agentId}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex flex-col gap-1">
              <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-white/35">
                Jira assignee hint
              </span>
              <input
                value={manualJiraAssignee}
                onChange={(event) => setManualJiraAssignee(event.target.value)}
                className="rounded border border-white/10 bg-black/50 px-2 py-2 font-mono text-[11px] text-white/80 outline-none"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-white/35">
                Current task
              </span>
              <input
                value={manualTask}
                onChange={(event) => setManualTask(event.target.value)}
                className="rounded border border-white/10 bg-black/50 px-2 py-2 font-mono text-[11px] text-white/80 outline-none"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-white/35">
                Blockers
              </span>
              <textarea
                value={manualBlockers}
                onChange={(event) => setManualBlockers(event.target.value)}
                rows={3}
                className="rounded border border-white/10 bg-black/50 px-2 py-2 font-mono text-[11px] text-white/80 outline-none"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-white/35">
                Manual note
              </span>
              <textarea
                value={manualNote}
                onChange={(event) => setManualNote(event.target.value)}
                rows={4}
                className="rounded border border-white/10 bg-black/50 px-2 py-2 font-mono text-[11px] text-white/80 outline-none"
              />
            </label>

            <button
              type="button"
              onClick={() => void handleSaveManualNotes()}
              className="rounded border border-cyan-500/25 bg-cyan-500/10 px-3 py-2 font-mono text-[10px] uppercase tracking-[0.18em] text-cyan-100 transition-colors hover:border-cyan-400/50 hover:text-white"
            >
              Save manual notes
            </button>
          </div>
        </div>

        {standup.meeting ? (
          <div className="mt-4 rounded border border-white/8 bg-white/[0.03] px-3 py-3 font-mono text-[11px] text-white/65">
            <div>Meeting phase: {standup.meeting.phase}</div>
            <div>Participants: {standup.meeting.participantOrder.length}</div>
            <div>
              Current speaker: {standup.meeting.currentSpeakerAgentId ?? "Waiting"}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
