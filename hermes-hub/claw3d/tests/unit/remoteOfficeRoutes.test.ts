import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { POST as postRemoteMessage } from "@/app/api/office/remote-message/route";
import { POST as postRemoteHandoff } from "@/app/api/office/remote-handoff/route";

const makeRequest = (path: string, body: unknown) =>
  new Request(`http://localhost/api/office/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

describe("remote office routes in hub mode", () => {
  const priorSecret = process.env.OFFICE_GATEWAY_SECRET;
  const hubSecret = "s".repeat(32);

  beforeEach(() => {
    process.env.OFFICE_GATEWAY_SECRET = hubSecret;
  });

  afterEach(() => {
    process.env.OFFICE_GATEWAY_SECRET = priorSecret;
    if (priorSecret === undefined) delete process.env.OFFICE_GATEWAY_SECRET;
  });

  it("remote-message returns 501 with a hub explanation", async () => {
    const response = await postRemoteMessage(
      makeRequest("remote-message", { agentId: "agent-1", message: "hello" })
    );
    expect(response.status).toBe(501);
    const body = (await response.json()) as { error?: string };
    expect(body.error).toContain("not available in the hub deployment");
  });

  it("remote-handoff returns 501 with a hub explanation", async () => {
    const response = await postRemoteHandoff(
      makeRequest("remote-handoff", { agentId: "agent-1", task: "do the thing" })
    );
    expect(response.status).toBe(501);
    const body = (await response.json()) as { error?: string };
    expect(body.error).toContain("not available in the hub deployment");
  });
});

describe("remote office routes in standalone mode", () => {
  const priorSecret = process.env.OFFICE_GATEWAY_SECRET;

  beforeEach(() => {
    delete process.env.OFFICE_GATEWAY_SECRET;
  });

  afterEach(() => {
    process.env.OFFICE_GATEWAY_SECRET = priorSecret;
    if (priorSecret === undefined) delete process.env.OFFICE_GATEWAY_SECRET;
  });

  it("remote-message still validates the payload instead of returning 501", async () => {
    const response = await postRemoteMessage(makeRequest("remote-message", {}));
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error?: string };
    expect(body.error).toBe("Remote agent ID is required.");
  });

  it("remote-handoff still validates the payload instead of returning 501", async () => {
    const response = await postRemoteHandoff(makeRequest("remote-handoff", {}));
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error?: string };
    expect(body.error).toBe("Remote agent ID is required.");
  });

  it("a short secret does not activate the hub gate", async () => {
    process.env.OFFICE_GATEWAY_SECRET = "short-secret";
    const response = await postRemoteMessage(makeRequest("remote-message", {}));
    expect(response.status).toBe(400);
  });
});
