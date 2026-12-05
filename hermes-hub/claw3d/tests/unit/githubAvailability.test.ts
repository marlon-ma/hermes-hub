import { beforeEach, describe, expect, it, vi } from "vitest";

const spawnSyncMock = vi.fn();

vi.mock("node:child_process", () => ({
  spawnSync: (...args: unknown[]) => spawnSyncMock(...args),
}));

import { loadGitHubDashboard, probeGitHubAvailability } from "@/lib/office/github";

type SpawnResult = {
  stdout: string;
  stderr: string;
  status: number | null;
  error?: Error;
};

const ok = (stdout: string): SpawnResult => ({ stdout, stderr: "", status: 0 });
const fail = (stderr: string, status = 1): SpawnResult => ({ stdout: "", stderr, status });

describe("probeGitHubAvailability", () => {
  beforeEach(() => {
    spawnSyncMock.mockReset();
  });

  it("reports missing-gh when the gh binary cannot be spawned", () => {
    spawnSyncMock.mockImplementation((command: string) => {
      if (command === "gh") {
        return { stdout: "", stderr: "", status: null, error: new Error("spawn gh ENOENT") };
      }
      return ok("");
    });

    const availability = probeGitHubAvailability();
    expect(availability.available).toBe(false);
    expect(availability.authState).toBe("missing-gh");
    expect(availability.account).toBeNull();
    expect(availability.reason).toBe("GitHub CLI is not installed.");
  });

  it("reports unauthenticated with the gh error text when gh api user fails", () => {
    spawnSyncMock.mockImplementation((command: string, args: string[]) => {
      if (command === "gh" && args[0] === "--version") return ok("gh version 2.62.0");
      if (command === "gh" && args[0] === "api") return fail("HTTP 401: Bad credentials");
      return ok("");
    });

    const availability = probeGitHubAvailability();
    expect(availability.available).toBe(false);
    expect(availability.authState).toBe("unauthenticated");
    expect(availability.reason).toBe("HTTP 401: Bad credentials");
  });

  it("reports the authenticated account when gh is ready", () => {
    spawnSyncMock.mockImplementation((command: string, args: string[]) => {
      if (command === "gh" && args[0] === "--version") return ok("gh version 2.62.0");
      if (command === "gh" && args[0] === "api") return ok("octocat\n");
      return ok("");
    });

    const availability = probeGitHubAvailability();
    expect(availability).toEqual({
      available: true,
      authState: "ready",
      account: "octocat",
      reason: null,
    });
  });

  it("loadGitHubDashboard short-circuits on an unavailable probe without calling gh", () => {
    spawnSyncMock.mockImplementation((command: string) => {
      if (command === "git") return ok("git@github.com:acme/widgets.git\n");
      return fail("gh should not run");
    });

    const dashboard = loadGitHubDashboard({
      available: false,
      authState: "missing-gh",
      account: null,
      reason: "GitHub CLI is not installed.",
    });

    expect(dashboard.ready).toBe(false);
    expect(dashboard.authState).toBe("missing-gh");
    expect(dashboard.message).toBe("GitHub CLI is not installed.");
    expect(dashboard.currentRepoSlug).toBe("acme/widgets");
    expect(dashboard.currentRepoPullRequests).toEqual([]);
    const ghCalls = spawnSyncMock.mock.calls.filter(([command]) => command === "gh");
    expect(ghCalls).toEqual([]);
  });
});
