import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  offboardPersonalComposio,
  type ComposioOffboardingClient,
  type ComposioOffboardingStore,
  type OffboardingAccountRow,
  type OffboardingTriggerRow,
} from "./offboarding.ts";

const USER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const RUNTIME_A = "11111111-1111-4111-8111-111111111111";
const RUNTIME_B = "22222222-2222-4222-8222-222222222222";

interface StoredAccount extends OffboardingAccountRow {
  runtimeId: string;
}
interface StoredTrigger extends OffboardingTriggerRow {
  runtimeId: string;
  enabled: boolean;
}

/** Error shaped like ComposioApiError for status-based handling. */
class RemoteError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * In-memory two-user control plane. Every mutation appends to `log` (shared
 * with the fake client) so ordering is assertable, and every method scopes by
 * userId the way the real service-role queries must.
 */
class FakeStore implements ComposioOffboardingStore {
  readonly log: string[];
  accounts = new Map<string, StoredAccount[]>();
  triggers = new Map<string, StoredTrigger[]>();
  sessions = new Map<string, Set<string>>(); // userId -> runtimeIds

  constructor(log: string[]) {
    this.log = log;
  }

  seedUser(
    userId: string,
    runtimeId: string,
    accounts: Array<Omit<StoredAccount, "runtimeId">>,
    triggers: Array<Omit<StoredTrigger, "runtimeId" | "enabled">>,
  ): void {
    this.accounts.set(
      userId,
      accounts.map((a) => ({ ...a, runtimeId })),
    );
    this.triggers.set(
      userId,
      triggers.map((t) => ({ ...t, runtimeId, enabled: true })),
    );
    this.sessions.set(userId, new Set([runtimeId]));
  }

  snapshot(userId: string): string {
    return JSON.stringify({
      accounts: this.accounts.get(userId) ?? [],
      triggers: this.triggers.get(userId) ?? [],
      sessions: [...(this.sessions.get(userId) ?? [])].sort(),
    });
  }

  async disableAccounts(userId: string, runtimeId: string): Promise<number> {
    this.log.push(`store.disableAccounts:${userId}`);
    let touched = 0;
    for (const account of this.accounts.get(userId) ?? []) {
      if (account.runtimeId === runtimeId && account.status !== "disabled") {
        account.status = "disabled";
        touched += 1;
      }
    }
    return touched;
  }

  async listTriggers(userId: string, runtimeId: string): Promise<OffboardingTriggerRow[]> {
    this.log.push(`store.listTriggers:${userId}`);
    return (this.triggers.get(userId) ?? [])
      .filter((t) => t.runtimeId === runtimeId)
      .map(({ rowId, connectedAccountId, composioTriggerId }) => ({
        rowId,
        connectedAccountId,
        composioTriggerId,
      }));
  }

  async disableTrigger(userId: string, rowId: string): Promise<void> {
    this.log.push(`store.disableTrigger:${rowId}`);
    for (const trigger of this.triggers.get(userId) ?? []) {
      if (trigger.rowId === rowId) trigger.enabled = false;
    }
  }

  async deleteTriggerRow(userId: string, rowId: string): Promise<void> {
    this.log.push(`store.deleteTriggerRow:${rowId}`);
    this.triggers.set(
      userId,
      (this.triggers.get(userId) ?? []).filter((t) => t.rowId !== rowId),
    );
  }

  async listAccounts(userId: string, runtimeId: string): Promise<OffboardingAccountRow[]> {
    this.log.push(`store.listAccounts:${userId}`);
    return (this.accounts.get(userId) ?? [])
      .filter((a) => a.runtimeId === runtimeId)
      .map(({ rowId, connectedAccountId, status }) => ({
        rowId,
        connectedAccountId,
        status,
      }));
  }

  async deleteAccountRow(userId: string, rowId: string): Promise<void> {
    this.log.push(`store.deleteAccountRow:${rowId}`);
    this.accounts.set(
      userId,
      (this.accounts.get(userId) ?? []).filter((a) => a.rowId !== rowId),
    );
  }

  async deleteSessionRow(userId: string, runtimeId: string): Promise<number> {
    this.log.push(`store.deleteSessionRow:${userId}`);
    const runtimes = this.sessions.get(userId);
    if (runtimes === undefined || !runtimes.has(runtimeId)) return 0;
    runtimes.delete(runtimeId);
    return 1;
  }
}

class FakeClient implements ComposioOffboardingClient {
  readonly log: string[];
  /** target id -> error to throw (consumed check happens per call). */
  failDelete = new Map<string, Error>();
  failTrigger = new Map<string, Error>();

  constructor(log: string[]) {
    this.log = log;
  }

  async deleteTrigger(composioTriggerId: string): Promise<void> {
    this.log.push(`client.deleteTrigger:${composioTriggerId}`);
    const error = this.failTrigger.get(composioTriggerId);
    if (error !== undefined) throw error;
  }

  async revokeConnectedAccount(connectedAccountId: string): Promise<void> {
    this.log.push(`client.revokeConnectedAccount:${connectedAccountId}`);
  }

  async deleteConnectedAccount(connectedAccountId: string): Promise<void> {
    this.log.push(`client.deleteConnectedAccount:${connectedAccountId}`);
    const error = this.failDelete.get(connectedAccountId);
    if (error !== undefined) throw error;
  }
}

function makeWorld() {
  const log: string[] = [];
  const store = new FakeStore(log);
  const client = new FakeClient(log);
  // User A: two accounts, one remotely-registered trigger, one session.
  store.seedUser(
    USER_A,
    RUNTIME_A,
    [
      { rowId: "row-acc-1", connectedAccountId: "ca_a1", status: "active" },
      { rowId: "row-acc-2", connectedAccountId: "ca_a2", status: "active" },
    ],
    [{ rowId: "row-trg-1", connectedAccountId: "ca_a1", composioTriggerId: "ti_a1" }],
  );
  // User B: the must-never-be-touched control group.
  store.seedUser(
    USER_B,
    RUNTIME_B,
    [{ rowId: "row-acc-b", connectedAccountId: "ca_b1", status: "active" }],
    [{ rowId: "row-trg-b", connectedAccountId: "ca_b1", composioTriggerId: "ti_b1" }],
  );
  return { log, store, client };
}

function run(store: FakeStore, client: FakeClient) {
  return offboardPersonalComposio({
    client,
    store,
    userId: USER_A,
    runtimeId: RUNTIME_A,
  });
}

// ---- (the) strict order --------------------------------------------------

test("executes freeze -> triggers -> accounts -> session in strict order", async () => {
  const { log, store, client } = makeWorld();
  const tombstone = await run(store, client);

  assert.deepEqual(log, [
    // 1. freeze
    `store.disableAccounts:${USER_A}`,
    // 2. triggers: disable, remote delete, row delete
    `store.listTriggers:${USER_A}`,
    "store.disableTrigger:row-trg-1",
    "client.deleteTrigger:ti_a1",
    "store.deleteTriggerRow:row-trg-1",
    // 3. accounts: revoke -> delete remote, then row delete
    `store.listAccounts:${USER_A}`,
    "client.revokeConnectedAccount:ca_a1",
    "client.deleteConnectedAccount:ca_a1",
    "store.deleteAccountRow:row-acc-1",
    "client.revokeConnectedAccount:ca_a2",
    "client.deleteConnectedAccount:ca_a2",
    "store.deleteAccountRow:row-acc-2",
    // 4. session
    `store.deleteSessionRow:${USER_A}`,
  ]);
  assert.deepEqual(tombstone.counts, {
    accountsFrozen: 2,
    triggersDeleted: 1,
    accountsDeleted: 2,
    sessionsDeleted: 1,
  });
  assert.equal(tombstone.complete, true);
  assert.deepEqual(tombstone.failures, []);
});

test("works without an optional revoke method (delete implies revoke)", async () => {
  const { log, store, client } = makeWorld();
  const deleteOnly: ComposioOffboardingClient = {
    deleteTrigger: (id) => client.deleteTrigger(id),
    deleteConnectedAccount: (id) => client.deleteConnectedAccount(id),
  };
  const tombstone = await offboardPersonalComposio({
    client: deleteOnly,
    store,
    userId: USER_A,
    runtimeId: RUNTIME_A,
  });
  assert.equal(tombstone.complete, true);
  assert.equal(tombstone.counts.accountsDeleted, 2);
  assert.ok(!log.some((entry) => entry.startsWith("client.revokeConnectedAccount")));
});

// ---- Composio-unavailable safety ----------------------------------------

test("a remote 500 on one account does not stop the rest", async () => {
  const { store, client } = makeWorld();
  client.failDelete.set("ca_a1", new RemoteError(500, "composio unavailable"));

  const tombstone = await run(store, client);

  // The second account and the session still got cleaned up.
  assert.equal(tombstone.counts.accountsDeleted, 1);
  assert.equal(tombstone.counts.triggersDeleted, 1);
  assert.equal(tombstone.counts.sessionsDeleted, 1);
  assert.equal(tombstone.complete, false);
  assert.deepEqual(
    tombstone.failures.map((f) => [f.step, f.target]),
    [["accounts", "ca_a1"]],
  );
  // The failed account's row survives for the retry.
  const remaining = store.accounts.get(USER_A) ?? [];
  assert.deepEqual(
    remaining.map((a) => [a.rowId, a.status]),
    [["row-acc-1", "disabled"]],
  );
});

test("remote 404s are tolerated as already-gone, not failures", async () => {
  const { store, client } = makeWorld();
  client.failTrigger.set("ti_a1", new RemoteError(404, "not found"));
  client.failDelete.set("ca_a1", new RemoteError(404, "not found"));

  const tombstone = await run(store, client);

  assert.equal(tombstone.complete, true);
  assert.deepEqual(tombstone.failures, []);
  assert.equal(tombstone.counts.triggersDeleted, 1);
  assert.equal(tombstone.counts.accountsDeleted, 2);
  assert.deepEqual(store.accounts.get(USER_A), []);
  assert.deepEqual(store.triggers.get(USER_A), []);
});

test("a remote failure on a trigger keeps its row and continues to accounts", async () => {
  const { store, client } = makeWorld();
  client.failTrigger.set("ti_a1", new RemoteError(503, "composio down"));

  const tombstone = await run(store, client);

  assert.equal(tombstone.counts.triggersDeleted, 0);
  assert.equal(tombstone.counts.accountsDeleted, 2); // accounts still swept
  assert.deepEqual(
    tombstone.failures.map((f) => [f.step, f.target]),
    [["triggers", "ti_a1"]],
  );
  // Row kept but disabled, so nothing fires while the retry is pending.
  const rows = store.triggers.get(USER_A) ?? [];
  assert.deepEqual(
    rows.map((t) => [t.rowId, t.enabled]),
    [["row-trg-1", false]],
  );
});

// ---- idempotency / re-run convergence ------------------------------------

test("re-run after a partial failure completes exactly the remainder", async () => {
  const { store, client } = makeWorld();
  client.failDelete.set("ca_a1", new RemoteError(500, "composio unavailable"));
  const first = await run(store, client);
  assert.equal(first.complete, false);

  client.failDelete.clear();
  const second = await run(store, client);

  assert.equal(second.complete, true);
  assert.deepEqual(second.failures, []);
  assert.deepEqual(second.counts, {
    accountsFrozen: 0, // already disabled by run one
    triggersDeleted: 0, // already gone
    accountsDeleted: 1, // exactly the survivor
    sessionsDeleted: 0, // already gone
  });
  assert.deepEqual(store.accounts.get(USER_A), []);
  assert.deepEqual(store.triggers.get(USER_A), []);
  assert.deepEqual([...(store.sessions.get(USER_A) ?? [])], []);
});

test("a fully-clean re-run is a no-op with no remote calls", async () => {
  const { log, store, client } = makeWorld();
  await run(store, client);
  const before = log.length;

  const tombstone = await run(store, client);

  assert.deepEqual(tombstone.counts, {
    accountsFrozen: 0,
    triggersDeleted: 0,
    accountsDeleted: 0,
    sessionsDeleted: 0,
  });
  assert.equal(tombstone.complete, true);
  const secondRun = log.slice(before);
  assert.ok(
    secondRun.every((entry) => entry.startsWith("store.")),
    `no client call may happen on an empty re-run: ${JSON.stringify(secondRun)}`,
  );
});

// ---- THE cross-user test --------------------------------------------------

test("user B's rows and remote accounts are never touched", async () => {
  const { log, store, client } = makeWorld();
  const untouched = store.snapshot(USER_B);

  await run(store, client);

  assert.equal(store.snapshot(USER_B), untouched);
  // No store mutation names a B row; no client call names a B remote id.
  for (const entry of log) {
    assert.ok(!entry.includes("row-acc-b"), entry);
    assert.ok(!entry.includes("row-trg-b"), entry);
    assert.ok(!entry.includes("ca_b1"), entry);
    assert.ok(!entry.includes("ti_b1"), entry);
    assert.ok(!entry.includes(USER_B), entry);
  }
});

test("cross-user isolation holds even when user A's cleanup partially fails", async () => {
  const { store, client } = makeWorld();
  client.failTrigger.set("ti_a1", new RemoteError(500, "boom"));
  client.failDelete.set("ca_a1", new RemoteError(500, "boom"));
  const untouched = store.snapshot(USER_B);

  const tombstone = await run(store, client);

  assert.equal(tombstone.complete, false);
  assert.equal(store.snapshot(USER_B), untouched);
});

// ---- tombstone hygiene ----------------------------------------------------

test("tombstone carries the sha256 digest and never the raw uuid", async () => {
  const { store, client } = makeWorld();
  const tombstone = await run(store, client);

  const expected = createHash("sha256").update(USER_A, "utf8").digest("hex");
  assert.equal(tombstone.userDigest, expected);
  assert.match(tombstone.userDigest, /^[0-9a-f]{64}$/);

  const serialized = JSON.stringify(tombstone);
  assert.ok(!serialized.includes(USER_A), "raw user uuid leaked into the tombstone");
  assert.ok(!serialized.includes(RUNTIME_A), "raw runtime uuid leaked into the tombstone");
});

test("failure messages in the tombstone have uuids scrubbed", async () => {
  const { store, client } = makeWorld();
  client.failDelete.set(
    "ca_a1",
    new RemoteError(500, `composio rejected user ${USER_A} for runtime ${RUNTIME_A}`),
  );

  const tombstone = await run(store, client);

  const serialized = JSON.stringify(tombstone);
  assert.ok(!serialized.includes(USER_A));
  assert.ok(!serialized.includes(RUNTIME_A));
  assert.equal(tombstone.failures.length, 1);
  assert.ok(tombstone.failures[0].message.includes("<uuid>"));
});

test("refuses empty identifiers", async () => {
  const { store, client } = makeWorld();
  await assert.rejects(
    offboardPersonalComposio({ client, store, userId: "", runtimeId: RUNTIME_A }),
    /userId/,
  );
  await assert.rejects(
    offboardPersonalComposio({ client, store, userId: USER_A, runtimeId: " " }),
    /runtimeId/,
  );
});
