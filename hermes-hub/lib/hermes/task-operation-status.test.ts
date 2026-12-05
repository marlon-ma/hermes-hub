import assert from "node:assert/strict";
import test from "node:test";
import { readTaskOperationStatuses } from "./task-operation-status.ts";

const requestedIds = (url: string | URL | Request) => new URL(String(url), "https://hub.test").searchParams.get("ids")!.split(",");

test("operation status reads respect the API's 50-id limit", async () => {
  const ids = Array.from({ length: 121 }, (_, index) => `op-${index}`);
  const calls: string[][] = [];
  const fetcher: typeof fetch = async (url) => {
    const batch = requestedIds(url);
    calls.push(batch);
    if (batch.length > 50) return Response.json({ error: "Too many ids" }, { status: 400 });
    return Response.json({ operations: batch.map((id) => ({ id, status: "done" })) });
  };
  const result = await readTaskOperationStatuses(ids, { fetcher });
  assert.deepEqual(calls.map((batch) => batch.length), [50, 50, 21]);
  assert.deepEqual(result.operations.map((operation) => operation.id), ids);
  assert.equal(result.error, null);
});

test("a failed batch preserves confirmed outcomes from the other batch", async () => {
  const ids = Array.from({ length: 51 }, (_, index) => `op-${index}`);
  const fetcher: typeof fetch = async (url) => {
    const batch = requestedIds(url);
    return batch[0] === "op-0"
      ? Response.json({ error: "Runtime status unavailable" }, { status: 503 })
      : Response.json({ operations: [{ id: "op-50", status: "done" }] });
  };
  const result = await readTaskOperationStatuses(ids, { fetcher });
  assert.deepEqual(result.operations, [{ id: "op-50", status: "done" }]);
  assert.equal(result.error, "Runtime status unavailable");
});

test("a network failure leaves successful batch outcomes intact", async () => {
  const ids = Array.from({ length: 51 }, (_, index) => `op-${index}`);
  const fetcher: typeof fetch = async (url) => {
    if (requestedIds(url)[0] === "op-0") throw new TypeError("Network failure");
    return Response.json({ operations: [{ id: "op-50", status: "failed", error: "Cannot delete task" }] });
  };
  const result = await readTaskOperationStatuses(ids, { fetcher });
  assert.equal(result.operations[0].status, "failed");
  assert.ok(result.error);
});
