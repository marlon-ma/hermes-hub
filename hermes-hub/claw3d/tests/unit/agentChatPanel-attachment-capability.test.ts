import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { AgentState } from "@/features/agents/state/store";
import { AgentChatPanel } from "@/features/agents/components/AgentChatPanel";

const createAgent = (): AgentState => ({
  agentId: "agent-1",
  name: "Agent One",
  sessionKey: "agent:agent-1:studio:test-session",
  status: "idle",
  sessionCreated: true,
  awaitingUserInput: false,
  hasUnseenActivity: false,
  outputLines: [],
  lastResult: null,
  lastDiff: null,
  runId: null,
  runStartedAt: null,
  streamText: null,
  thinkingTrace: null,
  latestOverride: null,
  latestOverrideKind: null,
  lastAssistantMessageAt: null,
  lastActivityAt: null,
  latestPreview: null,
  lastUserMessage: null,
  draft: "",
  sessionSettingsSynced: true,
  historyLoadedAt: null,
  historyFetchLimit: null,
  historyFetchedCount: null,
  historyMaybeTruncated: false,
  toolCallingEnabled: true,
  showThinkingTraces: true,
  model: null,
  thinkingLevel: null,
  avatarSeed: "seed-1",
  avatarUrl: null,
});

const baseProps = () => ({
  agent: createAgent(), isSelected: true, canSend: true, models: [], stopBusy: false,
  onLoadMoreHistory: vi.fn(), onModelChange: vi.fn(), onThinkingChange: vi.fn(),
  onDraftChange: vi.fn(), onSend: vi.fn(), onStopRun: vi.fn(), onAvatarShuffle: vi.fn(),
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("Office attachment capability", () => {
  it("copies the draft before a text-only handoff without sending or accepting files", async () => {
    const props = baseProps();
    const onOpenHubChat = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const { container } = render(createElement(AgentChatPanel, { ...props, attachmentsEnabled: false, onOpenHubChat }));
    expect(screen.queryByRole("button", { name: "Attach files" })).not.toBeInTheDocument();
    expect(container.querySelector('input[type="file"]')).toBeNull();
    const composer = screen.getByRole("textbox");
    fireEvent.change(composer, { target: { value: "My unsent note" } });
    fireEvent.drop(composer, { dataTransfer: { files: [new File(["example"], "sample.txt")] } });
    fireEvent.paste(composer, { clipboardData: { files: [new File(["example"], "sample.txt")] } });
    fireEvent.click(screen.getByRole("button", { name: "Copy draft and open Hub chat" }));
    await waitFor(() => expect(onOpenHubChat).toHaveBeenCalledOnce());
    expect(writeText).toHaveBeenCalledWith("My unsent note");
    expect(props.onSend).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(composer).toHaveValue("My unsent note");
  });

  it("keeps the draft and stays in Office if copying fails", async () => {
    const props = baseProps();
    const onOpenHubChat = vi.fn();
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: vi.fn().mockRejectedValue(new Error("Denied")) } });
    render(createElement(AgentChatPanel, { ...props, attachmentsEnabled: false, onOpenHubChat }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Keep this draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Copy draft and open Hub chat" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Could not copy your draft"));
    expect(onOpenHubChat).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox")).toHaveValue("Keep this draft");
  });

  it("keeps editing and sending paused while a clipboard handoff is pending", async () => {
    const props = baseProps();
    const onOpenHubChat = vi.fn();
    let finishCopy!: () => void;
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: vi.fn(() => new Promise<void>((resolve) => { finishCopy = resolve; })) } });
    render(createElement(AgentChatPanel, { ...props, attachmentsEnabled: false, onOpenHubChat }));
    const composer = screen.getByRole("textbox");
    fireEvent.change(composer, { target: { value: "Unsent Office draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Copy draft and open Hub chat" }));
    expect(composer).toHaveAttribute("readonly");
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(props.onSend).not.toHaveBeenCalled();
    expect(onOpenHubChat).not.toHaveBeenCalled();
    finishCopy();
    await waitFor(() => expect(onOpenHubChat).toHaveBeenCalledOnce());
  });

  it("preserves uploads and attachment-only sends for supported transports", async () => {
    const props = baseProps();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: "upload-1", name: "sample.txt", url: "/upload-1", contentType: "text/plain", extractedText: "example" }) }));
    const { container } = render(createElement(AgentChatPanel, props));
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [new File(["example"], "sample.txt", { type: "text/plain" })] } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Remove attachment sample.txt" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(props.onSend).toHaveBeenCalledWith("", [{ name: "sample.txt", url: "/upload-1", contentType: "text/plain", extractedText: "example" }]);
  });

  it("ignores an upload that completes after switching agents", async () => {
    const props = baseProps();
    let finish!: (result: unknown) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise((resolve) => { finish = resolve; })));
    const { container, rerender } = render(createElement(AgentChatPanel, props));
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [new File(["example"], "first-agent.txt")] } });
    rerender(createElement(AgentChatPanel, { ...props, agent: { ...props.agent, agentId: "agent-2", sessionKey: "agent:agent-2:main", draft: "Second agent draft" } }));
    finish({ ok: true, json: async () => ({ id: "upload-1", name: "first-agent.txt", url: "/upload-1", contentType: "text/plain" }) });
    await waitFor(() => expect(screen.getByRole("textbox")).toHaveValue("Second agent draft"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByRole("button", { name: "Remove attachment first-agent.txt" })).not.toBeInTheDocument();
  });
});
