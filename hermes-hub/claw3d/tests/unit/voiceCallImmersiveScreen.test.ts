import { createElement } from "react";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type {
  VoiceRecorderState,
  VoiceSendPayload,
} from "@/hooks/useVoiceRecorder";

type RecorderParams = {
  enabled: boolean;
  onVoiceSend?: (payload: VoiceSendPayload) => Promise<void>;
};

const recorderMock = vi.hoisted(() => ({
  state: "idle" as VoiceRecorderState,
  error: null as string | null,
  supported: true,
  params: null as RecorderParams | null,
  toggle: vi.fn(async () => {}),
}));

vi.mock("@/hooks/useVoiceRecorder", async (importOriginal) => {
  const original = await importOriginal<
    typeof import("@/hooks/useVoiceRecorder")
  >();
  return {
    ...original,
    useVoiceRecorder: (params: RecorderParams) => {
      recorderMock.params = params;
      return {
        state: recorderMock.state,
        error: recorderMock.error,
        supported: recorderMock.supported,
        start: vi.fn(),
        stop: vi.fn(),
        toggle: recorderMock.toggle,
        clearError: vi.fn(),
      };
    },
  };
});

import {
  resolveVoiceCallPhase,
  VoiceCallImmersiveScreen,
} from "@/features/office/screens/VoiceCallImmersiveScreen";

const createPayload = (): VoiceSendPayload => ({
  blob: new Blob(["audio"], { type: "audio/webm" }),
  mimeType: "audio/webm",
  fileName: "voice-note.webm",
});

const renderScreen = (
  overrides: Partial<Parameters<typeof VoiceCallImmersiveScreen>[0]> = {},
) => {
  const props = {
    agentName: "Ada",
    onTranscribeVoicePayload: vi.fn(async () => "Hello booth"),
    onSendTranscript: vi.fn(async () => {}),
    onClose: vi.fn(),
    ...overrides,
  };
  const utils = render(createElement(VoiceCallImmersiveScreen, props));
  return { props, utils };
};

describe("VoiceCallImmersiveScreen", () => {
  beforeEach(() => {
    recorderMock.state = "idle";
    recorderMock.error = null;
    recorderMock.supported = true;
    recorderMock.params = null;
    recorderMock.toggle.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it("cycles_phase_idle_recording_transcribing_sending", () => {
    expect(resolveVoiceCallPhase("idle", false)).toBe("idle");
    expect(resolveVoiceCallPhase("requesting", false)).toBe("requesting");
    expect(resolveVoiceCallPhase("recording", false)).toBe("recording");
    expect(resolveVoiceCallPhase("transcribing", false)).toBe("transcribing");
    // While the transcript travels through the chat send path the recorder
    // still reports "transcribing"; the sending flag wins.
    expect(resolveVoiceCallPhase("transcribing", true)).toBe("sending");
  });

  it("shows_the_recorder_state_on_the_push_to_talk_button", () => {
    const { props, utils } = renderScreen();
    expect(screen.getByText("Tap to talk")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Start talking" }),
    ).toBeInTheDocument();

    recorderMock.state = "recording";
    utils.rerender(createElement(VoiceCallImmersiveScreen, props));
    expect(screen.getByText("Listening - tap to send")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Stop recording and send" }),
    ).toBeInTheDocument();
  });

  it("toggles_recording_when_the_mic_button_is_pressed", () => {
    renderScreen();
    fireEvent.click(screen.getByRole("button", { name: "Start talking" }));
    expect(recorderMock.toggle).toHaveBeenCalledTimes(1);
  });

  it("transcribes_appends_the_user_turn_and_sends_it", async () => {
    let resolveSend: () => void = () => {};
    const sendGate = new Promise<void>((resolve) => {
      resolveSend = resolve;
    });
    const onSendTranscript = vi.fn(() => sendGate);
    const onTranscribeVoicePayload = vi.fn(async () => "  Hello booth  ");
    renderScreen({ onSendTranscript, onTranscribeVoicePayload });

    expect(recorderMock.params?.onVoiceSend).toBeTypeOf("function");
    let voiceSendPromise: Promise<void> = Promise.resolve();
    act(() => {
      voiceSendPromise = recorderMock.params!.onVoiceSend!(createPayload());
    });

    await waitFor(() => {
      expect(screen.getByText("Hello booth")).toBeInTheDocument();
    });
    expect(screen.getByText("You")).toBeInTheDocument();
    // Send in flight: the status label reads "Sending".
    expect(screen.getByText("Sending")).toBeInTheDocument();
    expect(onSendTranscript).toHaveBeenCalledWith("Hello booth");

    await act(async () => {
      resolveSend();
      await voiceSendPromise;
    });
    expect(screen.getByText("Tap to talk")).toBeInTheDocument();
  });

  it("skips_sending_when_the_transcription_is_ignored", async () => {
    const onSendTranscript = vi.fn(async () => {});
    const onTranscribeVoicePayload = vi.fn(async () => null);
    renderScreen({ onSendTranscript, onTranscribeVoicePayload });

    await act(async () => {
      await recorderMock.params!.onVoiceSend!(createPayload());
    });
    expect(onSendTranscript).not.toHaveBeenCalled();
    expect(screen.queryByText("You")).not.toBeInTheDocument();
  });

  it("appends_new_finalized_agent_replies_without_replaying_history", async () => {
    const { props, utils } = renderScreen({
      latestAssistantReply: { entryId: "old-entry", text: "An old answer." },
    });
    // The reply that predates the call is history, not a live turn.
    expect(screen.queryByText("An old answer.")).not.toBeInTheDocument();

    utils.rerender(
      createElement(VoiceCallImmersiveScreen, {
        ...props,
        latestAssistantReply: { entryId: "new-entry", text: "On it." },
      }),
    );
    await waitFor(() => {
      expect(screen.getByText("On it.")).toBeInTheDocument();
    });
    // The header shows the agent name once; the turn label adds a second.
    expect(screen.getAllByText("Ada").length).toBeGreaterThan(1);
  });

  it("shows_the_live_stream_while_the_agent_is_replying", () => {
    renderScreen({ agentStreamText: "Thinking about the rollout..." });
    expect(
      screen.getByText("Thinking about the rollout..."),
    ).toBeInTheDocument();
    expect(screen.getByText("Ada is replying")).toBeInTheDocument();
  });

  it("links_to_settings_when_voice_replies_are_disabled", () => {
    const onOpenSettings = vi.fn();
    renderScreen({ voiceRepliesEnabled: false, onOpenSettings });
    const hint = screen.getByRole("button", {
      name: "Enable voice replies in Settings",
    });
    fireEvent.click(hint);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it("hides_the_settings_hint_when_voice_replies_are_enabled", () => {
    renderScreen({ voiceRepliesEnabled: true, onOpenSettings: vi.fn() });
    expect(
      screen.queryByRole("button", { name: "Enable voice replies in Settings" }),
    ).not.toBeInTheDocument();
  });

  it("ends_the_call_from_the_end_call_button", () => {
    const { props } = renderScreen();
    fireEvent.click(screen.getByRole("button", { name: /End call/i }));
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });
});
