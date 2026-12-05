import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DELETE, GET, PUT } from "@/app/api/task-store/route";

const makeTempDir = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));

const makeRequest = (
  method: string,
  body?: unknown,
  headers?: Record<string, string>
) =>
  new Request("http://localhost/api/task-store", {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

describe("task store route", () => {
  const priorStateDir = process.env.OPENCLAW_STATE_DIR;
  const priorSecret = process.env.OFFICE_GATEWAY_SECRET;
  let tempDir: string | null = null;

  beforeEach(() => {
    // Standalone mode: no hub secret.
    delete process.env.OFFICE_GATEWAY_SECRET;
  });

  afterEach(() => {
    process.env.OPENCLAW_STATE_DIR = priorStateDir;
    process.env.OFFICE_GATEWAY_SECRET = priorSecret;
    if (priorSecret === undefined) delete process.env.OFFICE_GATEWAY_SECRET;
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it("GET returns an empty task list by default", async () => {
    tempDir = makeTempDir("task-store-route-get");
    process.env.OPENCLAW_STATE_DIR = tempDir;

    const response = await GET(makeRequest("GET"));
    const body = (await response.json()) as { tasks?: unknown[] };

    expect(response.status).toBe(200);
    expect(body.tasks).toEqual([]);
  });

  it("PUT upserts a task and DELETE archives it", async () => {
    tempDir = makeTempDir("task-store-route-put");
    process.env.OPENCLAW_STATE_DIR = tempDir;

    const putResponse = await PUT(
      makeRequest("PUT", {
        task: {
          id: "task-1",
          title: "Research mtulsa.com",
          status: "todo",
          source: "claw3d_manual",
        },
      })
    );
    const putBody = (await putResponse.json()) as {
      task?: { id?: string; isArchived?: boolean; history?: Array<{ type?: string }> };
    };

    expect(putResponse.status).toBe(200);
    expect(putBody.task?.id).toBe("task-1");
    expect(putBody.task?.history?.[0]?.type).toBe("created");

    const deleteResponse = await DELETE(
      makeRequest("DELETE", { id: "task-1" })
    );
    const deleteBody = (await deleteResponse.json()) as {
      task?: { isArchived?: boolean; history?: Array<{ type?: string }> };
    };

    expect(deleteResponse.status).toBe(200);
    expect(deleteBody.task?.isArchived).toBe(true);
    expect(deleteBody.task?.history?.some((entry) => entry.type === "archived")).toBe(true);
  });

  it("PUT returns 400 for missing task payload", async () => {
    tempDir = makeTempDir("task-store-route-put-no-task");
    process.env.OPENCLAW_STATE_DIR = tempDir;

    const response = await PUT(makeRequest("PUT", { notTask: true }));
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error?: string };
    expect(body.error).toContain("Task payload is required");
  });

  it("PUT returns 400 for empty id or title", async () => {
    tempDir = makeTempDir("task-store-route-put-empty");
    process.env.OPENCLAW_STATE_DIR = tempDir;

    const response = await PUT(
      makeRequest("PUT", { task: { id: "", title: "Something" } })
    );
    expect(response.status).toBe(400);

    const response2 = await PUT(
      makeRequest("PUT", { task: { id: "x", title: "" } })
    );
    expect(response2.status).toBe(400);
  });

  it("PUT returns 400 for invalid status enum", async () => {
    tempDir = makeTempDir("task-store-route-put-bad-status");
    process.env.OPENCLAW_STATE_DIR = tempDir;

    const response = await PUT(
      makeRequest("PUT", {
        task: { id: "t-1", title: "Test", status: "banana" },
      })
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error?: string };
    expect(body.error).toContain("Invalid status");
  });

  it("PUT returns 400 for invalid source enum", async () => {
    tempDir = makeTempDir("task-store-route-put-bad-source");
    process.env.OPENCLAW_STATE_DIR = tempDir;

    const response = await PUT(
      makeRequest("PUT", {
        task: { id: "t-1", title: "Test", source: "alien" },
      })
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error?: string };
    expect(body.error).toContain("Invalid source");
  });

  it("PUT returns 400 for invalid JSON body", async () => {
    tempDir = makeTempDir("task-store-route-put-bad-json");
    process.env.OPENCLAW_STATE_DIR = tempDir;

    const response = await PUT(
      new Request("http://localhost/api/task-store", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: "not valid json{{{",
      })
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error?: string };
    expect(body.error).toContain("Invalid JSON");
  });

  it("DELETE returns 404 for non-existent task", async () => {
    tempDir = makeTempDir("task-store-route-delete-404");
    process.env.OPENCLAW_STATE_DIR = tempDir;

    const response = await DELETE(
      makeRequest("DELETE", { id: "does-not-exist" })
    );
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error?: string };
    expect(body.error).toContain("not found");
  });

  it("DELETE returns 400 for missing id", async () => {
    tempDir = makeTempDir("task-store-route-delete-no-id");
    process.env.OPENCLAW_STATE_DIR = tempDir;

    const response = await DELETE(
      makeRequest("DELETE", { id: "" })
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error?: string };
    expect(body.error).toContain("id is required");
  });

  it("DELETE returns 400 for invalid JSON body", async () => {
    tempDir = makeTempDir("task-store-route-delete-bad-json");
    process.env.OPENCLAW_STATE_DIR = tempDir;

    const response = await DELETE(
      new Request("http://localhost/api/task-store", {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: "broken{",
      })
    );
    expect(response.status).toBe(400);
  });

  it("ignores tenant headers in standalone mode and keeps the legacy path", async () => {
    tempDir = makeTempDir("task-store-route-standalone-headers");
    process.env.OPENCLAW_STATE_DIR = tempDir;

    const tenantHeaders = { "x-office-org": "acme", "x-office-uid": "u1" };
    await PUT(
      makeRequest(
        "PUT",
        { task: { id: "t-legacy", title: "Legacy", status: "todo", source: "claw3d_manual" } },
        tenantHeaders
      )
    );

    const legacyPath = path.join(tempDir, "claw3d", "task-manager", "tasks.json");
    const scopedPath = path.join(tempDir, "claw3d", "task-manager", "acme", "u1", "tasks.json");
    expect(fs.existsSync(legacyPath)).toBe(true);
    expect(fs.existsSync(scopedPath)).toBe(false);
  });

  it("all responses include cache-control: no-store", async () => {
    tempDir = makeTempDir("task-store-route-cache");
    process.env.OPENCLAW_STATE_DIR = tempDir;

    const getResp = await GET(makeRequest("GET"));
    expect(getResp.headers.get("cache-control")).toBe("no-store");

    const putResp = await PUT(
      makeRequest("PUT", { task: { id: "t-1", title: "T" } })
    );
    expect(putResp.headers.get("cache-control")).toBe("no-store");
  });
});

describe("task store route in hub mode", () => {
  const priorStateDir = process.env.OPENCLAW_STATE_DIR;
  const priorSecret = process.env.OFFICE_GATEWAY_SECRET;
  const hubSecret = "s".repeat(32);
  let tempDir: string | null = null;

  beforeEach(() => {
    process.env.OFFICE_GATEWAY_SECRET = hubSecret;
  });

  afterEach(() => {
    process.env.OPENCLAW_STATE_DIR = priorStateDir;
    process.env.OFFICE_GATEWAY_SECRET = priorSecret;
    if (priorSecret === undefined) delete process.env.OFFICE_GATEWAY_SECRET;
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  const tenantHeaders = { "x-office-org": "acme", "x-office-uid": "u1" };

  it("returns 401 when tenant headers are missing", async () => {
    tempDir = makeTempDir("task-store-route-hub-401");
    process.env.OPENCLAW_STATE_DIR = tempDir;

    const getResp = await GET(makeRequest("GET"));
    expect(getResp.status).toBe(401);

    const putResp = await PUT(
      makeRequest("PUT", { task: { id: "t-1", title: "T" } })
    );
    expect(putResp.status).toBe(401);

    const deleteResp = await DELETE(makeRequest("DELETE", { id: "t-1" }));
    expect(deleteResp.status).toBe(401);
  });

  it("stores tasks under the tenant-scoped path", async () => {
    tempDir = makeTempDir("task-store-route-hub-scoped");
    process.env.OPENCLAW_STATE_DIR = tempDir;

    const putResp = await PUT(
      makeRequest(
        "PUT",
        { task: { id: "t-1", title: "Scoped", status: "todo", source: "claw3d_manual" } },
        tenantHeaders
      )
    );
    expect(putResp.status).toBe(200);

    const scopedPath = path.join(tempDir, "claw3d", "task-manager", "acme", "u1", "tasks.json");
    const legacyPath = path.join(tempDir, "claw3d", "task-manager", "tasks.json");
    expect(fs.existsSync(scopedPath)).toBe(true);
    expect(fs.existsSync(legacyPath)).toBe(false);
  });

  it("keeps tenants isolated from each other on read", async () => {
    tempDir = makeTempDir("task-store-route-hub-isolation");
    process.env.OPENCLAW_STATE_DIR = tempDir;

    await PUT(
      makeRequest(
        "PUT",
        { task: { id: "t-1", title: "Mine", status: "todo", source: "claw3d_manual" } },
        tenantHeaders
      )
    );

    const otherResp = await GET(
      makeRequest("GET", undefined, { "x-office-org": "acme", "x-office-uid": "u2" })
    );
    const otherBody = (await otherResp.json()) as { tasks?: unknown[] };
    expect(otherBody.tasks).toEqual([]);

    const mineResp = await GET(makeRequest("GET", undefined, tenantHeaders));
    const mineBody = (await mineResp.json()) as { tasks?: unknown[] };
    expect(mineBody.tasks).toHaveLength(1);
  });
});
