import { describe, expect, it } from "vitest";

import { normalizeOfficePresenceSnapshot } from "@/lib/office/presence";

describe("normalizeOfficePresenceSnapshot", () => {
  it("keeps real upstream states", () => {
    const snapshot = normalizeOfficePresenceSnapshot({
      workspaceId: "ws-1",
      timestamp: "2026-08-25T00:00:00.000Z",
      agents: [
        { agentId: "a", name: "Alpha", state: "working" },
        { agentId: "b", name: "Beta", state: "idle" },
        { agentId: "c", name: "Gamma", state: "meeting" },
        { agentId: "d", name: "Delta", state: "error" },
      ],
    });
    expect(snapshot.agents.map((agent) => agent.state)).toEqual([
      "working",
      "idle",
      "meeting",
      "error",
    ]);
  });

  it("normalizes a missing state to unknown instead of synthesizing one", () => {
    const snapshot = normalizeOfficePresenceSnapshot({
      workspaceId: "ws-1",
      timestamp: "2026-08-25T00:00:00.000Z",
      agents: [{ agentId: "a", name: "Alpha" }],
    });
    expect(snapshot.agents).toHaveLength(1);
    expect(snapshot.agents[0]?.state).toBe("unknown");
  });

  it("normalizes an unrecognized state to unknown", () => {
    const snapshot = normalizeOfficePresenceSnapshot({
      agents: [
        { agentId: "a", name: "Alpha", state: "sleeping" },
        { agentId: "b", name: "Beta", state: 42 },
      ],
    });
    expect(snapshot.agents.map((agent) => agent.state)).toEqual([
      "unknown",
      "unknown",
    ]);
  });

  it("falls back to an empty snapshot for a non-record payload", () => {
    const snapshot = normalizeOfficePresenceSnapshot(null, "fallback-ws");
    expect(snapshot.workspaceId).toBe("fallback-ws");
    expect(snapshot.agents).toEqual([]);
  });
});
