"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AudioLines, Mic, PhoneCall, PhoneOff, Square } from "lucide-react";
import { ImmersiveShell } from "@/features/office/components/ImmersiveShell";
import {
  useVoiceRecorder,
  type VoiceRecorderState,
  type VoiceSendPayload,
} from "@/hooks/useVoiceRecorder";

/**
 * User-initiated voice conversation room behind the phone booth. Clicking the
 * booth opens this takeover for the selected (or booth-default) agent: the
 * user speaks a turn (recorded + transcribed through the existing voice
 * pipeline), the transcript goes through the normal chat send path, and the
 * agent's finalized reply lands back here as a transcript turn. Spoken agent
 * replies are handled by the screen-wide finalized-reply listener in
 * OfficeScreen (enqueueVoiceReply), so this screen never speaks on its own -
 * that keeps a single playback queue and avoids double audio.
 *
 * The agent-directive phone-call path (agents "making calls" with TTS
 * scenarios) is separate and still renders PhoneBoothImmersiveScreen.
 */

export type VoiceCallPhase = VoiceRecorderState | "sending";

export type VoiceCallTurn = {
  id: string;
  speaker: "user" | "agent";
  text: string;
};

export type VoiceCallAssistantReply = {
  entryId: string;
  text: string;
};

/**
 * The push-to-talk button cycles idle -> requesting -> recording ->
 * transcribing -> sending -> idle. The recorder hook owns the first four
 * states; "sending" is layered on top while the transcript travels through
 * the chat send path (the recorder still reports "transcribing" then).
 */
export const resolveVoiceCallPhase = (
  recorderState: VoiceRecorderState,
  sending: boolean,
): VoiceCallPhase => (sending ? "sending" : recorderState);

export const VOICE_CALL_PHASE_LABELS: Record<VoiceCallPhase, string> = {
  idle: "Tap to talk",
  requesting: "Requesting microphone",
  recording: "Listening - tap to send",
  transcribing: "Transcribing",
  sending: "Sending",
};

export function VoiceCallImmersiveScreen({
  agentName,
  agentStreamText = null,
  latestAssistantReply = null,
  canSend = true,
  voiceRepliesEnabled = false,
  onTranscribeVoicePayload,
  onSendTranscript,
  onOpenSettings,
  onClose,
}: {
  agentName: string;
  /** Live streaming text while the agent is composing its reply. */
  agentStreamText?: string | null;
  /** Latest finalized assistant reply for the call agent, from the store. */
  latestAssistantReply?: VoiceCallAssistantReply | null;
  canSend?: boolean;
  voiceRepliesEnabled?: boolean;
  onTranscribeVoicePayload: (
    payload: VoiceSendPayload,
  ) => Promise<string | null>;
  onSendTranscript: (transcript: string) => Promise<void>;
  onOpenSettings?: () => void;
  onClose: () => void;
}) {
  const [turns, setTurns] = useState<VoiceCallTurn[]>([]);
  const [sending, setSending] = useState(false);
  const userTurnCounterRef = useRef(0);
  const lastSeenReplyIdRef = useRef<string | null | undefined>(undefined);
  const transcriptScrollRef = useRef<HTMLDivElement | null>(null);

  const handleVoicePayload = useCallback(
    async (payload: VoiceSendPayload) => {
      const transcript = (await onTranscribeVoicePayload(payload))?.trim();
      if (!transcript) return;
      userTurnCounterRef.current += 1;
      setTurns((previous) => [
        ...previous,
        {
          id: `user:${userTurnCounterRef.current}`,
          speaker: "user",
          text: transcript,
        },
      ]);
      setSending(true);
      try {
        await onSendTranscript(transcript);
      } finally {
        setSending(false);
      }
    },
    [onSendTranscript, onTranscribeVoicePayload],
  );

  const {
    state: recorderState,
    error: voiceError,
    supported: voiceSupported,
    toggle: toggleRecording,
    clearError: clearVoiceError,
  } = useVoiceRecorder({
    enabled: canSend,
    onVoiceSend: handleVoicePayload,
  });

  const phase = resolveVoiceCallPhase(recorderState, sending);
  const busy = phase === "transcribing" || phase === "sending";

  // Finalized agent replies land as transcript turns. Prime with whatever
  // reply predates the call so history is not replayed as a live answer.
  useEffect(() => {
    if (lastSeenReplyIdRef.current === undefined) {
      lastSeenReplyIdRef.current = latestAssistantReply?.entryId ?? null;
      return;
    }
    if (!latestAssistantReply) return;
    if (latestAssistantReply.entryId === lastSeenReplyIdRef.current) return;
    lastSeenReplyIdRef.current = latestAssistantReply.entryId;
    const text = latestAssistantReply.text.trim();
    if (!text) return;
    setTurns((previous) => [
      ...previous,
      {
        id: `agent:${latestAssistantReply.entryId}`,
        speaker: "agent",
        text,
      },
    ]);
  }, [latestAssistantReply]);

  const agentStreamPreview = agentStreamText?.trim() ?? "";

  useEffect(() => {
    const container = transcriptScrollRef.current;
    if (!container) return;
    container.scrollTop = container.scrollHeight;
  }, [agentStreamPreview, turns]);

  const statusLabel = agentStreamPreview
    ? `${agentName} is replying`
    : VOICE_CALL_PHASE_LABELS[phase];

  return (
    <ImmersiveShell
      label="Voice Call"
      onClose={onClose}
      className="fixed inset-0 z-50 overflow-hidden bg-[radial-gradient(circle_at_top,#0f172a_0%,#050816_46%,#02030a_100%)] text-white"
      closeButtonClassName="absolute right-5 top-5 z-10 flex h-10 w-10 items-center justify-center rounded-full border border-sky-200/20 bg-[#03111f]/82 text-sky-50/78 backdrop-blur-sm transition-colors hover:border-sky-200/40 hover:text-white"
    >
      <div className="pointer-events-none absolute inset-0 opacity-25 [background-image:linear-gradient(rgba(56,189,248,0.08)_1px,transparent_1px),linear-gradient(90deg,rgba(56,189,248,0.08)_1px,transparent_1px)] [background-size:22px_22px]" />
      <div className="relative flex h-full items-center justify-center px-6 py-8">
        <div className="flex h-full max-h-[820px] w-full max-w-2xl flex-col rounded-[36px] border border-sky-300/18 bg-slate-950/70 p-7 shadow-[0_24px_90px_rgba(2,8,23,0.75)]">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3 text-[11px] uppercase tracking-[0.28em] text-sky-200/70">
              <PhoneCall className="h-4 w-4" />
              Voice Call
            </div>
            <div className="text-[11px] uppercase tracking-[0.24em] text-sky-200/55">
              {statusLabel}
            </div>
          </div>
          <div className="mt-3 text-3xl font-semibold tracking-[0.06em] text-sky-50">
            {agentName}
          </div>

          <div
            ref={transcriptScrollRef}
            className="mt-6 flex-1 space-y-3 overflow-y-auto rounded-[24px] border border-sky-300/14 bg-slate-900/70 p-5"
          >
            {turns.length === 0 && !agentStreamPreview ? (
              <div className="flex h-full items-center justify-center text-sm text-sky-200/45">
                Hold the line - tap the microphone and start talking.
              </div>
            ) : null}
            {turns.map((turn) => (
              <div
                key={turn.id}
                className={`rounded-[20px] border px-4 py-3 ${
                  turn.speaker === "user"
                    ? "border-sky-300/18 bg-sky-400/10 text-sky-50"
                    : "border-slate-700 bg-slate-900/90 text-slate-100"
                }`}
              >
                <div className="text-[10px] uppercase tracking-[0.22em] opacity-60">
                  {turn.speaker === "user" ? "You" : agentName}
                </div>
                <div className="mt-1.5 text-sm leading-6">{turn.text}</div>
              </div>
            ))}
            {agentStreamPreview ? (
              <div className="rounded-[20px] border border-slate-700 bg-slate-900/90 text-slate-100 px-4 py-3">
                <div className="flex items-center gap-2 text-[10px] uppercase tracking-[0.22em] opacity-60">
                  <AudioLines className="h-3 w-3" />
                  {agentName}
                </div>
                <div className="mt-1.5 text-sm leading-6 opacity-80">
                  {agentStreamPreview}
                </div>
              </div>
            ) : null}
          </div>

          {voiceError ? (
            <div className="mt-4 flex items-center justify-between rounded-2xl border border-rose-400/30 bg-rose-500/10 px-4 py-2.5 text-sm text-rose-100">
              <span>{voiceError}</span>
              <button
                type="button"
                onClick={clearVoiceError}
                className="rounded-full border border-rose-300/30 px-3 py-1 text-[11px] uppercase tracking-[0.18em] text-rose-100/80 transition-colors hover:border-rose-200/50 hover:text-white"
              >
                Dismiss
              </button>
            </div>
          ) : null}
          {!voiceRepliesEnabled ? (
            <div className="mt-4 rounded-2xl border border-sky-300/14 bg-slate-900/80 px-4 py-2.5 text-sm text-sky-200/70">
              Spoken replies are off, so answers arrive as text only.{" "}
              {onOpenSettings ? (
                <button
                  type="button"
                  onClick={onOpenSettings}
                  className="underline decoration-sky-300/50 underline-offset-2 transition-colors hover:text-sky-100"
                >
                  Enable voice replies in Settings
                </button>
              ) : null}
            </div>
          ) : null}

          <div className="mt-6 flex items-center justify-center gap-8">
            <button
              type="button"
              onClick={() => {
                void toggleRecording();
              }}
              disabled={busy || !voiceSupported || !canSend}
              aria-label={
                phase === "recording" ? "Stop recording and send" : "Start talking"
              }
              className={`flex h-24 w-24 items-center justify-center rounded-full border transition-all disabled:cursor-not-allowed disabled:opacity-50 ${
                phase === "recording" || phase === "requesting"
                  ? "border-emerald-300/50 bg-emerald-400/18 text-emerald-50 shadow-[0_0_32px_rgba(74,222,128,0.3)]"
                  : busy
                    ? "border-sky-300/25 bg-sky-400/10 text-sky-100"
                    : "border-sky-300/30 bg-sky-400/12 text-sky-50 hover:border-sky-200/50 hover:bg-sky-400/18"
              }`}
            >
              {phase === "recording" ? (
                <Square className="h-9 w-9" />
              ) : busy ? (
                <AudioLines className="h-10 w-10 animate-pulse" />
              ) : (
                <Mic className="h-10 w-10" />
              )}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="inline-flex items-center gap-3 rounded-2xl border border-rose-400/35 bg-rose-500/14 px-6 py-3 text-sm uppercase tracking-[0.22em] text-rose-100 transition-colors hover:border-rose-300/55 hover:bg-rose-500/22 hover:text-white"
            >
              <PhoneOff className="h-4 w-4" />
              End call
            </button>
          </div>
          {!voiceSupported ? (
            <div className="mt-3 text-center text-xs text-sky-200/50">
              This browser does not support microphone recording.
            </div>
          ) : null}
        </div>
      </div>
    </ImmersiveShell>
  );
}
