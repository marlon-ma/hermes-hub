// Proves createSupabaseComposioOffboardingStore filters EVERY query by user_id:
// user B's rows are never returned, frozen, or deleted when user A is offboarded,
// even when A names a row id that actually belongs to B. A hand-rolled fake
// Supabase (chainable, thenable query builder over in-memory tables) stands in
// for the service-role client — no network, no real Supabase.

import assert from "node:assert/strict";
import test from "node:test";

import { createSupabaseComposioOffboardingStore } from "./offboarding-store.ts";

const USER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const RT_A = "11111111-1111-4111-8111-111111111111";
const RT_B = "22222222-2222-4222-8222-222222222222";
const DERIVED_A = "cmp_p_derived_a";

type Row = Record<string, unknown>;
type Filter = { col: string; kind: "eq" | "neq"; val: unknown };

class FakeTable {
  rows: Row[];
  constructor(rows: Row[]) {
    this.rows = rows;
  }
}

class FakeQuery implements PromiseLike<{ data: Row[] | null; error: null }> {
  private readonly table: FakeTable;
  private op: "select" | "update" | "delete" = "select";
  private patch: Row = {};
  private returning = false;
  private filters: Filter[] = [];

  constructor(table: FakeTable) {
    this.table = table;
  }

  select(): this {
    this.returning = true;
    return this;
  }
  update(patch: Row): this {
    this.op = "update";
    this.patch = patch;
    return this;
  }
  delete(): this {
    this.op = "delete";
    return this;
  }
  eq(col: string, val: unknown): this {
    this.filters.push({ col, kind: "eq", val });
    return this;
  }
  neq(col: string, val: unknown): this {
    this.filters.push({ col, kind: "neq", val });
    return this;
  }

  private matches(row: Row): boolean {
    return this.filters.every((f) =>
      f.kind === "eq" ? row[f.col] === f.val : row[f.col] !== f.val,
    );
  }

  private exec(): { data: Row[] | null; error: null } {
    const matched = this.table.rows.filter((row) => this.matches(row));
    if (this.op === "update") {
      for (const row of matched) Object.assign(row, this.patch);
    } else if (this.op === "delete") {
      this.table.rows = this.table.rows.filter((row) => !this.matches(row));
    }
    const data =
      this.op === "select" || this.returning ? matched.map((row) => ({ ...row })) : null;
    return { data, error: null };
  }

  then<TResult1 = { data: Row[] | null; error: null }, TResult2 = never>(
    onfulfilled?:
      | ((value: { data: Row[] | null; error: null }) => TResult1 | PromiseLike<TResult1>)
      | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    return Promise.resolve(this.exec()).then(onfulfilled, onrejected);
  }
}

class FakeSupabase {
  private readonly tables: Record<string, FakeTable>;
  constructor(tables: Record<string, FakeTable>) {
    this.tables = tables;
  }
  from(name: string): FakeQuery {
    const table = this.tables[name];
    if (table === undefined) throw new Error(`unexpected table ${name}`);
    return new FakeQuery(table);
  }
}

// A no-op Composio client: the store's user_id scoping is under test, not the
// remote wrapper (that is exercised in offboarding.test.ts).
const noopComposio = {
  deleteTrigger: async () => {},
  deleteConnectedAccount: async () => {},
};

function seed() {
  const accounts = new FakeTable([
    { id: "acc-a1", user_id: USER_A, runtime_id: RT_A, connected_account_id: "ca_a1", status: "active" },
    { id: "acc-a2", user_id: USER_A, runtime_id: RT_A, connected_account_id: "ca_a2", status: "active" },
    { id: "acc-b1", user_id: USER_B, runtime_id: RT_B, connected_account_id: "ca_b1", status: "active" },
  ]);
  const triggers = new FakeTable([
    {
      id: "trg-a1",
      user_id: USER_A,
      runtime_id: RT_A,
      connected_account_id: "ca_a1",
      composio_trigger_id: "ti_a1",
      enabled: true,
    },
    {
      id: "trg-b1",
      user_id: USER_B,
      runtime_id: RT_B,
      connected_account_id: "ca_b1",
      composio_trigger_id: "ti_b1",
      enabled: true,
    },
  ]);
  const sessions = new FakeTable([
    { runtime_id: RT_A, user_id: USER_A },
    { runtime_id: RT_B, user_id: USER_B },
  ]);
  const supabase = new FakeSupabase({
    personal_composio_accounts: accounts,
    personal_composio_triggers: triggers,
    personal_composio_sessions: sessions,
  });
  const { store, client } = createSupabaseComposioOffboardingStore(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    supabase as any,
    noopComposio,
    DERIVED_A,
  );
  return { supabase, accounts, triggers, sessions, store, client };
}

test("listAccounts / listTriggers return only the named user's rows", async () => {
  const { store } = seed();
  const accounts = await store.listAccounts(USER_A, RT_A);
  assert.deepEqual(
    accounts.map((a) => a.rowId).sort(),
    ["acc-a1", "acc-a2"],
  );
  assert.ok(!accounts.some((a) => a.connectedAccountId === "ca_b1"));

  const triggers = await store.listTriggers(USER_A, RT_A);
  assert.deepEqual(triggers.map((t) => t.rowId), ["trg-a1"]);
  assert.equal(triggers[0].composioTriggerId, "ti_a1");
});

test("disableAccounts only freezes the named user's rows and counts them", async () => {
  const { store, accounts } = seed();
  const frozen = await store.disableAccounts(USER_A, RT_A);
  assert.equal(frozen, 2);
  // User B's row is untouched.
  const b = accounts.rows.find((r) => r.id === "acc-b1");
  assert.equal(b?.status, "active");
  // A second freeze is a no-op (the neq guard), proving convergence.
  assert.equal(await store.disableAccounts(USER_A, RT_A), 0);
});

test("deleteAccountRow will not delete a row owned by another user", async () => {
  const { store, accounts } = seed();
  // User A tries to delete user B's account row id.
  await store.deleteAccountRow(USER_A, "acc-b1");
  assert.ok(
    accounts.rows.some((r) => r.id === "acc-b1"),
    "user B's account row must survive an A-scoped delete",
  );
  // A's own row deletes normally.
  await store.deleteAccountRow(USER_A, "acc-a1");
  assert.ok(!accounts.rows.some((r) => r.id === "acc-a1"));
});

test("deleteTriggerRow / disableTrigger will not touch another user's rows", async () => {
  const { store, triggers } = seed();
  await store.deleteTriggerRow(USER_A, "trg-b1");
  assert.ok(triggers.rows.some((r) => r.id === "trg-b1"), "B's trigger row must survive");

  await store.disableTrigger(USER_A, "trg-b1");
  assert.equal(triggers.rows.find((r) => r.id === "trg-b1")?.enabled, true);

  await store.disableTrigger(USER_A, "trg-a1");
  assert.equal(triggers.rows.find((r) => r.id === "trg-a1")?.enabled, false);
});

test("deleteSessionRow only removes the named user's session and counts it", async () => {
  const { store, sessions } = seed();
  // A cannot delete B's session by naming B's runtime under A's user id.
  assert.equal(await store.deleteSessionRow(USER_A, RT_B), 0);
  assert.ok(sessions.rows.some((r) => r.runtime_id === RT_B));

  assert.equal(await store.deleteSessionRow(USER_A, RT_A), 1);
  assert.ok(!sessions.rows.some((r) => r.runtime_id === RT_A));
});

test("the bound client forwards the derived id to deleteConnectedAccount", async () => {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const composio = {
    deleteTrigger: async (id: string) => {
      calls.push({ method: "deleteTrigger", args: [id] });
    },
    deleteConnectedAccount: async (id: string, userId: string) => {
      calls.push({ method: "deleteConnectedAccount", args: [id, userId] });
    },
  };
  const supabase = new FakeSupabase({
    personal_composio_accounts: new FakeTable([]),
    personal_composio_triggers: new FakeTable([]),
    personal_composio_sessions: new FakeTable([]),
  });
  const { client } = createSupabaseComposioOffboardingStore(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    supabase as any,
    composio,
    DERIVED_A,
  );
  await client.deleteTrigger("ti_x");
  await client.deleteConnectedAccount("ca_x");
  assert.deepEqual(calls, [
    { method: "deleteTrigger", args: ["ti_x"] },
    { method: "deleteConnectedAccount", args: ["ca_x", DERIVED_A] },
  ]);
});
