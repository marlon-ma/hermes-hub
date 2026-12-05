import { describe, expect, it, vi } from "vitest";

import {
  parseHubToOfficeMessage,
  parseOfficeToHubMessage,
  postToHub,
  type OfficeToHubMessage,
} from "@/lib/hub-bridge";

const ORIGIN = "https://hub.example.com";

describe("parseHubToOfficeMessage", () => {
  it("parses focus, board, and edit messages", () => {
    expect(
      parseHubToOfficeMessage(
        { origin: ORIGIN, data: { v: 1, type: "office:focus-agent", agentId: "saad" } },
        ORIGIN,
      ),
    ).toEqual({ v: 1, type: "office:focus-agent", agentId: "saad" });
    expect(
      parseHubToOfficeMessage({ origin: ORIGIN, data: { v: 1, type: "office:open-board" } }, ORIGIN),
    ).toEqual({ v: 1, type: "office:open-board" });
    expect(
      parseHubToOfficeMessage(
        { origin: ORIGIN, data: { v: 1, type: "office:open-board", taskId: "t-9" } },
        ORIGIN,
      ),
    ).toEqual({ v: 1, type: "office:open-board", taskId: "t-9" });
    expect(
      parseHubToOfficeMessage(
        { origin: ORIGIN, data: { v: 1, type: "office:edit-agent", agentId: "saad" } },
        ORIGIN,
      ),
    ).toEqual({ v: 1, type: "office:edit-agent", agentId: "saad" });
  });

  it("carries a short tool label and a bounded reply preview on desk activity", () => {
    expect(
      parseHubToOfficeMessage(
        { origin: ORIGIN, data: { v: 1, type: "office:agent-activity", agentId: "saad", state: "working", tool: "web_search" } },
        ORIGIN,
      ),
    ).toEqual({ v: 1, type: "office:agent-activity", agentId: "saad", state: "working", tool: "web_search" });
    expect(
      parseHubToOfficeMessage(
        { origin: ORIGIN, data: { v: 1, type: "office:agent-activity", agentId: "saad", state: "replied", preview: "Done." } },
        ORIGIN,
      ),
    ).toEqual({ v: 1, type: "office:agent-activity", agentId: "saad", state: "replied", preview: "Done." });
    for (const data of [
      { v: 1, type: "office:agent-activity", agentId: "saad", state: "working", tool: "x".repeat(65) },
      { v: 1, type: "office:agent-activity", agentId: "saad", state: "replied", preview: "x".repeat(241) },
      { v: 1, type: "office:agent-activity", agentId: "saad", state: "replied", text: "full transcript" },
    ]) {
      expect(parseHubToOfficeMessage({ origin: ORIGIN, data }, ORIGIN)).toBeNull();
    }
  });

  it("pins open-path to the allowlisted hub routes", () => {
    for (const path of ["/skills", "/connections", "/tasks?task=t-1", "/agents/new"]) {
      expect(parseOfficeToHubMessage({ origin: ORIGIN, data: { v: 1, type: "hub:open-path", path } }, ORIGIN)).toEqual({ v: 1, type: "hub:open-path", path });
    }
    for (const path of ["/settings", "//evil.example.com/skills", "/skills extra", 7]) {
      expect(parseOfficeToHubMessage({ origin: ORIGIN, data: { v: 1, type: "hub:open-path", path } }, ORIGIN)).toBeNull();
    }
  });

  it("parses the chat-host announcement and desk activity mirrors", () => {
    expect(
      parseHubToOfficeMessage({ origin: ORIGIN, data: { v: 1, type: "office:chat-host" } }, ORIGIN),
    ).toEqual({ v: 1, type: "office:chat-host" });
    expect(
      parseHubToOfficeMessage({ origin: ORIGIN, data: { v: 1, type: "office:chat-host", url: "/x" } }, ORIGIN),
    ).toBeNull();
    expect(
      parseHubToOfficeMessage(
        { origin: ORIGIN, data: { v: 1, type: "office:agent-activity", agentId: "saad", state: "working" } },
        ORIGIN,
      ),
    ).toEqual({ v: 1, type: "office:agent-activity", agentId: "saad", state: "working" });
    for (const data of [
      { v: 1, type: "office:agent-activity", agentId: "saad" },
      { v: 1, type: "office:agent-activity", agentId: "saad", state: "dancing" },
      { v: 1, type: "office:agent-activity", state: "idle" },
      { v: 1, type: "office:agent-activity", agentId: "", state: "idle" },
    ]) {
      expect(parseHubToOfficeMessage({ origin: ORIGIN, data }, ORIGIN)).toBeNull();
    }
  });

  it("drops messages from a foreign or empty origin", () => {
    const data = { v: 1, type: "office:focus-agent", agentId: "saad" };
    expect(parseHubToOfficeMessage({ origin: "https://evil.example.com", data }, ORIGIN)).toBeNull();
    expect(parseHubToOfficeMessage({ origin: "", data }, ORIGIN)).toBeNull();
    // A missing expected origin fails closed rather than matching "".
    expect(parseHubToOfficeMessage({ origin: "", data }, "")).toBeNull();
  });

  it("drops malformed envelopes, unknown types, and bad ids", () => {
    const cases: unknown[] = [
      null,
      "office:focus-agent",
      ["office:focus-agent"],
      { type: "office:focus-agent", agentId: "saad" }, // no version
      { v: 2, type: "office:focus-agent", agentId: "saad" }, // wrong version
      { v: 1, type: "office:focus-agent" }, // no id
      { v: 1, type: "office:focus-agent", agentId: "" },
      { v: 1, type: "office:focus-agent", agentId: 7 },
      { v: 1, type: "office:focus-agent", agentId: "x".repeat(300) },
      { v: 1, type: "office:open-board", taskId: 9 },
      { v: 1, type: "office:edit-agent" }, // no id
      { v: 1, type: "office:edit-agent", agentId: "" },
      { v: 1, type: "office:edit-agent", agentId: 7 },
      { v: 1, type: "office:edit-agent", agentId: "x".repeat(300) },
      { v: 1, type: "office:teleport", agentId: "saad" }, // unknown type
      { v: 1, type: "hub:open-task", taskId: "t-42" }, // wrong direction
    ];
    for (const data of cases) {
      expect(parseHubToOfficeMessage({ origin: ORIGIN, data }, ORIGIN)).toBeNull();
    }
  });
});

describe("parseOfficeToHubMessage", () => {
  it("accepts a new-chat handoff carrying at most a desk id", () => {
    const message = { v: 1, type: "hub:open-chat" };
    expect(parseOfficeToHubMessage({ origin: ORIGIN, data: message }, ORIGIN)).toEqual(message);
    expect(parseOfficeToHubMessage({ origin: "https://other.example", data: message }, ORIGIN)).toBeNull();
    for (const extra of [{ path: "/other" }, { message: "private text" }, { workspaceMode: "company" }, { files: [] }, { agentId: "saad", text: "hi" }]) {
      expect(parseOfficeToHubMessage({ origin: ORIGIN, data: { ...message, ...extra } }, ORIGIN)).toBeNull();
    }
    expect(
      parseOfficeToHubMessage({ origin: ORIGIN, data: { ...message, agentId: "support-triage" } }, ORIGIN),
    ).toEqual({ v: 1, type: "hub:open-chat", agentId: "support-triage" });
    for (const agentId of ["", 7, "x".repeat(300), null]) {
      expect(parseOfficeToHubMessage({ origin: ORIGIN, data: { ...message, agentId } }, ORIGIN)).toBeNull();
    }
  });
  it("parses task and conversation messages", () => {
    expect(
      parseOfficeToHubMessage(
        { origin: ORIGIN, data: { v: 1, type: "hub:open-task", taskId: "t-42" } },
        ORIGIN,
      ),
    ).toEqual({ v: 1, type: "hub:open-task", taskId: "t-42" });
    expect(
      parseOfficeToHubMessage(
        { origin: ORIGIN, data: { v: 1, type: "hub:open-conversation", conversationId: "c-7" } },
        ORIGIN,
      ),
    ).toEqual({ v: 1, type: "hub:open-conversation", conversationId: "c-7" });
  });

  it("parses open-agents with and without a path", () => {
    expect(
      parseOfficeToHubMessage({ origin: ORIGIN, data: { v: 1, type: "hub:open-agents" } }, ORIGIN),
    ).toEqual({ v: 1, type: "hub:open-agents" });
    expect(
      parseOfficeToHubMessage(
        { origin: ORIGIN, data: { v: 1, type: "hub:open-agents", path: "/agents/new" } },
        ORIGIN,
      ),
    ).toEqual({ v: 1, type: "hub:open-agents", path: "/agents/new" });
  });

  it("drops open-agents paths outside the /agents routes", () => {
    const cases: unknown[] = [
      { v: 1, type: "hub:open-agents", path: "/tasks" },
      { v: 1, type: "hub:open-agents", path: "//evil.example.com/agents" },
      { v: 1, type: "hub:open-agents", path: "https://evil.example.com/agents" },
      { v: 1, type: "hub:open-agents", path: "/agents//new" },
      { v: 1, type: "hub:open-agents", path: "/agents/new extra" },
      { v: 1, type: "hub:open-agents", path: `/agents/${"x".repeat(300)}` },
      { v: 1, type: "hub:open-agents", path: 7 },
    ];
    for (const data of cases) {
      expect(parseOfficeToHubMessage({ origin: ORIGIN, data }, ORIGIN)).toBeNull();
    }
  });

  it("drops foreign origins and bad payloads", () => {
    expect(
      parseOfficeToHubMessage(
        { origin: "https://evil.example.com", data: { v: 1, type: "hub:open-task", taskId: "t-42" } },
        ORIGIN,
      ),
    ).toBeNull();
    const cases: unknown[] = [
      { v: 1, type: "hub:open-task" },
      { v: 1, type: "hub:open-task", taskId: "" },
      { v: 1, type: "hub:open-conversation", conversationId: { id: "c-7" } },
      { v: 1, type: "hub:something-else", taskId: "t-42" },
    ];
    for (const data of cases) {
      expect(parseOfficeToHubMessage({ origin: ORIGIN, data }, ORIGIN)).toBeNull();
    }
  });
});

describe("postToHub", () => {
  const message: OfficeToHubMessage = { v: 1, type: "hub:open-task", taskId: "t-42" };

  it("posts to the parent pinned to our own origin when embedded", () => {
    const postMessage = vi.fn();
    const host = { parent: { postMessage }, location: { origin: ORIGIN } };
    expect(postToHub(message, host)).toBe(true);
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith(message, ORIGIN);
  });

  it("is a no-op when the office is not embedded", () => {
    // Standalone: window.parent === window.
    const standalone: { parent: unknown; location: { origin: string } } = {
      parent: null,
      location: { origin: ORIGIN },
    };
    standalone.parent = standalone;
    expect(postToHub(message, standalone as Parameters<typeof postToHub>[1])).toBe(false);

    expect(postToHub(message, { parent: null, location: { origin: ORIGIN } })).toBe(false);
  });
});
