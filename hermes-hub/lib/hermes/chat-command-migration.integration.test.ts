import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";

type ClaimResult = {
  assistant_message_id?: string | null;
  blocking_command_id?: string | null;
  disposition: "blocked" | "reused" | "started";
  runtime_id: string;
  runtime_profile: string | null;
  runtime_run_id?: string | null;
  state: string;
};

type ReconcileResult = {
  reconciled: boolean;
  state: string;
};

type ReviewResult = {
  assistant_message_id: string;
  recorded: boolean;
  reviewed_at: string;
  state: string;
};

type PgError = Error & { code?: string };

const IDS = {
  organization: "10000000-0000-4000-8000-000000000001",
  otherUser: "20000000-0000-4000-8000-000000000002",
  personalRuntime: "30000000-0000-4000-8000-000000000003",
  runtime: "30000000-0000-4000-8000-000000000001",
  replacementRuntime: "30000000-0000-4000-8000-000000000002",
  user: "20000000-0000-4000-8000-000000000001",
} as const;

const SCOPE_A = "a".repeat(64);
const SCOPE_B = "b".repeat(64);
const SCOPE_C = "c".repeat(64);
const SCOPE_D = "d".repeat(64);
const SESSION_A = "c".repeat(64);
const SESSION_B = "d".repeat(64);
const SESSION_C = "e".repeat(64);
const SESSION_D = "f".repeat(64);

async function expectPgError(
  operation: () => Promise<unknown>,
  expectedCode: string,
): Promise<PgError> {
  try {
    await operation();
  } catch (error) {
    assert.ok(error instanceof Error);
    const pgError = error as PgError;
    assert.equal(pgError.code, expectedCode, pgError.message);
    return pgError;
  }
  assert.fail(`Expected PostgreSQL error ${expectedCode}.`);
}

async function bootstrapSupabasePrerequisites(db: PGlite): Promise<void> {
  // PGlite supplies PostgreSQL itself; these are only the pre-existing Supabase
  // objects referenced by this one migration. Keeping the fixture minimal makes
  // the protocol test fast while still executing the real PL/pgSQL and ACLs.
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create role supabase_auth_admin;

    create schema auth;
    create schema private;

    create table auth.users (
      id uuid primary key
    );

    create table public.organizations (
      id uuid primary key
    );

    create table public.runtime_instances (
      id uuid primary key,
      organization_id uuid not null references public.organizations(id),
      user_id uuid references auth.users(id),
      workspace_mode text not null,
      status text not null,
      check (
        (workspace_mode = 'company' and user_id is null)
        or (workspace_mode = 'personal' and user_id is not null)
      )
    );

    create table public.runtime_workspace_access (
      organization_id uuid not null references public.organizations(id),
      user_id uuid not null references auth.users(id),
      runtime_id uuid not null references public.runtime_instances(id) on delete restrict,
      workspace_mode text not null,
      enabled boolean not null,
      unique (organization_id, user_id, workspace_mode)
    );

    create table public.memberships (
      organization_id uuid not null references public.organizations(id),
      user_id uuid not null references auth.users(id),
      status text not null,
      primary key (organization_id, user_id)
    );

    create table public.audit_events (
      id uuid primary key default gen_random_uuid(),
      organization_id uuid not null references public.organizations(id),
      subject_user_id uuid references auth.users(id),
      actor_type text not null,
      actor_id text not null,
      event_type text not null,
      object_type text,
      object_id text,
      metadata jsonb not null default '{}'::jsonb,
      created_at timestamptz not null default now()
    );

    create function auth.uid()
    returns uuid language sql stable
    as $$ select null::uuid $$;

    create function private.is_org_member(uuid)
    returns boolean language sql stable security definer set search_path = ''
    as $$ select true $$;

    grant usage on schema private to authenticated;
    grant execute on function private.is_org_member(uuid) to authenticated;

    -- Existing Supabase projects automatically expose new public tables to the
    -- Data API roles. The migration must revoke these defaults explicitly;
    -- otherwise service_role can bypass the state machine and its audit writes.
    alter default privileges in schema public
      grant select, insert, update, delete on tables to anon, authenticated, service_role;
  `);
}

async function insertWorkspaceAccess(
  db: PGlite,
  input: { runtimeId: string; userId: string; workspaceMode: "company" | "personal" },
): Promise<void> {
  await db.query(
    `insert into public.runtime_workspace_access(
       organization_id, user_id, runtime_id, workspace_mode, enabled
     ) values ($1::uuid, $2::uuid, $3::uuid, $4, true)`,
    [IDS.organization, input.userId, input.runtimeId, input.workspaceMode],
  );
}

async function insertRuntimeAccess(
  db: PGlite,
  runtimeId: string,
  workspaceMode: "company" | "personal" = "company",
  userId = IDS.user,
): Promise<void> {
  const runtimeOwnerId = workspaceMode === "personal" ? userId : null;
  await db.query(
    `insert into public.runtime_instances(
       id, organization_id, user_id, workspace_mode, status
     ) values ($1::uuid, $2::uuid, $3::uuid, $4, 'ready')`,
    [runtimeId, IDS.organization, runtimeOwnerId, workspaceMode],
  );
  await insertWorkspaceAccess(db, { runtimeId, userId, workspaceMode });
}

async function insertAuthorizedRuntimeFixture(db: PGlite): Promise<void> {
  await db.query("insert into auth.users(id) values ($1::uuid)", [IDS.user]);
  await db.query("insert into public.organizations(id) values ($1::uuid)", [IDS.organization]);
  await db.query(
    "insert into public.memberships(organization_id, user_id, status) values ($1::uuid, $2::uuid, 'active')",
    [IDS.organization, IDS.user],
  );
  await insertRuntimeAccess(db, IDS.runtime);
  await insertRuntimeAccess(db, IDS.personalRuntime, "personal");
}

async function replaceRuntime(db: PGlite): Promise<void> {
  await db.query("delete from public.runtime_workspace_access where runtime_id = $1::uuid", [IDS.runtime]);
  await db.query("delete from public.runtime_instances where id = $1::uuid", [IDS.runtime]);
  await insertRuntimeAccess(db, IDS.replacementRuntime);
}

async function claim(
  db: PGlite,
  input: {
    commandId: string;
    payload: string;
    runtimeId?: string;
    scope: string;
    session: string;
    targetUserId?: string;
    runtimeProfile?: string | null;
    workspaceMode?: "company" | "personal";
  },
): Promise<ClaimResult> {
  const result = await db.query<{ result: ClaimResult }>(
    `select public.claim_runtime_chat_command(
       $1::uuid, $2::uuid, $3::uuid, $4, $5, 'chat', $6, $7, $8
     ) as result`,
    [
      input.targetUserId ?? IDS.user,
      input.commandId,
      input.runtimeId ?? IDS.runtime,
      input.runtimeProfile ?? null,
      input.workspaceMode ?? "company",
      input.scope,
      input.session,
      input.payload,
    ],
  );
  assert.equal(result.rows.length, 1);
  return result.rows[0].result;
}

async function transition(
  db: PGlite,
  input: {
    actor?: "system" | "user";
    assistantMessageId?: string | null;
    commandId: string;
    reason?: string | null;
    runId?: string | null;
    state: string;
    targetUserId?: string;
  },
): Promise<void> {
  await db.query(
    `select public.transition_runtime_chat_command(
       $1::uuid, $2::uuid, $3, $4, $5, $6, $7
     )`,
    [
      input.targetUserId ?? IDS.user,
      input.commandId,
      input.state,
      input.runId ?? null,
      input.assistantMessageId ?? null,
      input.actor ?? "system",
      input.reason ?? null,
    ],
  );
}

async function reconcile(db: PGlite, commandId: string): Promise<ReconcileResult> {
  const result = await db.query<{ result: ReconcileResult }>(
    "select public.reconcile_runtime_chat_command($1::uuid, $2::uuid) as result",
    [IDS.user, commandId],
  );
  return {
    reconciled: result.rows[0].result.reconciled,
    state: result.rows[0].result.state,
  };
}

async function review(
  db: PGlite,
  commandId: string,
  reason = "result_unavailable_checked",
): Promise<ReviewResult> {
  const result = await db.query<{ result: ReviewResult }>(
    "select public.review_runtime_chat_command($1::uuid, $2::uuid, $3) as result",
    [IDS.user, commandId, reason],
  );
  return result.rows[0].result;
}

async function createMigratedDb(): Promise<PGlite> {
  const db = new PGlite();
  const migration = await readFile(
    new URL("../../supabase/migrations/20260811194615_runtime_chat_command_protocol.sql", import.meta.url),
    "utf8",
  );
  await bootstrapSupabasePrerequisites(db);
  await db.exec(migration);
  await insertAuthorizedRuntimeFixture(db);
  return db;
}

test("chat command RPCs remain service-only despite Supabase default table grants", async () => {
  const db = await createMigratedDb();
  const commandId = "40000000-0000-4000-8000-000000000001";
  try {
    await db.exec("set role authenticated");
    await expectPgError(
      () => claim(db, {
        commandId,
        payload: "1".repeat(64),
        scope: SCOPE_A,
        session: SESSION_A,
      }),
      "42501",
    );
    await expectPgError(() => transition(db, { commandId, state: "failed" }), "42501");
    await expectPgError(() => reconcile(db, commandId), "42501");
    await expectPgError(() => review(db, commandId), "42501");
    await expectPgError(
      () => db.query(
        `select private.claim_runtime_chat_command(
           $1::uuid, $2::uuid, $3::uuid, null, 'company', 'chat', $4, $5, $6
         )`,
        [IDS.user, commandId, IDS.runtime, SCOPE_A, SESSION_A, "1".repeat(64)],
      ),
      "42501",
    );
    await db.exec("reset role");

    await db.exec("set role anon");
    await expectPgError(
      () => claim(db, {
        commandId,
        payload: "1".repeat(64),
        scope: SCOPE_A,
        session: SESSION_A,
      }),
      "42501",
    );
    await db.exec("reset role");

    await db.exec("set role service_role");
    const privileges = await db.query<{ del: boolean; ins: boolean; sel: boolean; upd: boolean }>(`
      select
        has_table_privilege(current_user, 'public.runtime_chat_commands', 'select') as sel,
        has_table_privilege(current_user, 'public.runtime_chat_commands', 'insert') as ins,
        has_table_privilege(current_user, 'public.runtime_chat_commands', 'update') as upd,
        has_table_privilege(current_user, 'public.runtime_chat_commands', 'delete') as del
    `);
    assert.deepEqual(privileges.rows[0], { del: false, ins: false, sel: false, upd: false });
    await expectPgError(
      () => db.query("select state from public.runtime_chat_commands"),
      "42501",
    );

    const started = await claim(db, {
      commandId,
      payload: "1".repeat(64),
      scope: SCOPE_A,
      session: SESSION_A,
    });
    assert.equal(started.disposition, "started");
    await transition(db, { commandId, reason: "test_cleanup", state: "failed" });
  } finally {
    await db.close();
  }
});

test("claim supports organization-owned company and user-owned personal runtimes", async () => {
  const db = await createMigratedDb();
  const companyCommand = "40000000-0000-4000-8000-000000000005";
  const personalCommand = "40000000-0000-4000-8000-000000000006";
  const sharedCompanyCommand = "40000000-0000-4000-8000-000000000007";
  const wrongPersonalCommand = "40000000-0000-4000-8000-000000000008";
  try {
    const ownership = await db.query<{ id: string; user_id: string | null; workspace_mode: string }>(
      `select id::text, user_id::text, workspace_mode
       from public.runtime_instances
       where id in ($1::uuid, $2::uuid)
       order by workspace_mode`,
      [IDS.runtime, IDS.personalRuntime],
    );
    assert.deepEqual(ownership.rows, [
      { id: IDS.runtime, user_id: null, workspace_mode: "company" },
      { id: IDS.personalRuntime, user_id: IDS.user, workspace_mode: "personal" },
    ]);

    await db.query("insert into auth.users(id) values ($1::uuid)", [IDS.otherUser]);
    await db.query(
      "insert into public.memberships(organization_id, user_id, status) values ($1::uuid, $2::uuid, 'active')",
      [IDS.organization, IDS.otherUser],
    );
    await insertWorkspaceAccess(db, {
      runtimeId: IDS.runtime,
      userId: IDS.otherUser,
      workspaceMode: "company",
    });
    // Deliberately model a bad access mapping: personal ownership must still
    // reject a different user even when an enabled access row exists.
    await insertWorkspaceAccess(db, {
      runtimeId: IDS.personalRuntime,
      userId: IDS.otherUser,
      workspaceMode: "personal",
    });

    await db.exec("set role service_role");
    const company = await claim(db, {
      commandId: companyCommand,
      payload: "b".repeat(64),
      scope: SCOPE_A,
      session: SESSION_A,
    });
    assert.equal(company.disposition, "started");
    assert.equal(company.runtime_id, IDS.runtime);
    assert.equal(company.runtime_profile, null);

    const personal = await claim(db, {
      commandId: personalCommand,
      payload: "c".repeat(64),
      runtimeId: IDS.personalRuntime,
      scope: SCOPE_B,
      session: SESSION_B,
      workspaceMode: "personal",
    });
    assert.equal(personal.disposition, "started");
    assert.equal(personal.runtime_id, IDS.personalRuntime);
    assert.equal(personal.runtime_profile, null);

    const sharedCompany = await claim(db, {
      commandId: sharedCompanyCommand,
      payload: "d".repeat(64),
      scope: SCOPE_A,
      session: SESSION_A,
      targetUserId: IDS.otherUser,
    });
    assert.equal(sharedCompany.disposition, "started");
    assert.equal(sharedCompany.runtime_id, IDS.runtime);

    await expectPgError(
      () => claim(db, {
        commandId: wrongPersonalCommand,
        payload: "e".repeat(64),
        runtimeId: IDS.personalRuntime,
        scope: SCOPE_B,
        session: SESSION_B,
        targetUserId: IDS.otherUser,
        workspaceMode: "personal",
      }),
      "42501",
    );

    await transition(db, { commandId: companyCommand, reason: "test_cleanup", state: "failed" });
    await transition(db, { commandId: personalCommand, reason: "test_cleanup", state: "failed" });
    await transition(db, {
      commandId: sharedCompanyCommand,
      reason: "test_cleanup",
      state: "failed",
      targetUserId: IDS.otherUser,
    });
  } finally {
    await db.close();
  }
});

test("runtime profile is an immutable execution snapshot, not a writer scope", async () => {
  const db = await createMigratedDb();
  const originalCommand = "40000000-0000-4000-8000-000000000009";
  const replacementCommand = "40000000-0000-4000-8000-00000000000a";
  const invalidCommand = "40000000-0000-4000-8000-00000000000b";
  try {
    await db.exec("set role service_role");
    await expectPgError(
      () => claim(db, {
        commandId: invalidCommand,
        payload: "f".repeat(64),
        runtimeProfile: "invalid/profile",
        scope: SCOPE_C,
        session: SESSION_C,
      }),
      "22023",
    );

    const original = await claim(db, {
      commandId: originalCommand,
      payload: "1".repeat(64),
      runtimeProfile: "agent_profile_v1",
      scope: SCOPE_C,
      session: SESSION_C,
    });
    assert.equal(original.disposition, "started");
    assert.equal(original.runtime_profile, "agent_profile_v1");

    const sameIdAfterProfileChange = await claim(db, {
      commandId: originalCommand,
      payload: "1".repeat(64),
      runtimeProfile: "agent_profile_v2",
      scope: SCOPE_C,
      session: SESSION_C,
    });
    assert.equal(sameIdAfterProfileChange.disposition, "reused");
    assert.equal(sameIdAfterProfileChange.runtime_id, IDS.runtime);
    assert.equal(sameIdAfterProfileChange.runtime_profile, "agent_profile_v1");

    await transition(db, { commandId: originalCommand, reason: "test_cleanup", state: "failed" });
    const replacement = await claim(db, {
      commandId: replacementCommand,
      payload: "2".repeat(64),
      runtimeProfile: "agent_profile_v2",
      scope: SCOPE_C,
      session: SESSION_C,
    });
    assert.equal(replacement.disposition, "started");
    assert.equal(replacement.runtime_profile, "agent_profile_v2");
    await transition(db, { commandId: replacementCommand, reason: "test_cleanup", state: "failed" });
    await db.exec("reset role");

    const snapshots = await db.query<{ command_id: string; runtime_profile: string }>(
      `select command_id::text, runtime_profile
       from public.runtime_chat_commands
       where command_id in ($1::uuid, $2::uuid)
       order by command_id`,
      [originalCommand, replacementCommand],
    );
    assert.deepEqual(snapshots.rows, [
      { command_id: originalCommand, runtime_profile: "agent_profile_v1" },
      { command_id: replacementCommand, runtime_profile: "agent_profile_v2" },
    ]);
  } finally {
    await db.close();
  }
});

test("logical admission survives runtime reprovisioning without rerunning a command id", async () => {
  const db = await createMigratedDb();
  const concurrentA = "40000000-0000-4000-8000-000000000011";
  const concurrentB = "40000000-0000-4000-8000-000000000012";
  const originalCommand = "40000000-0000-4000-8000-000000000013";
  const nextCommand = "40000000-0000-4000-8000-000000000014";
  try {
    await db.exec("set role service_role");
    const concurrentInputs = [
      { commandId: concurrentA, payload: "1".repeat(64), scope: SCOPE_A, session: SESSION_A },
      { commandId: concurrentB, payload: "2".repeat(64), scope: SCOPE_A, session: SESSION_A },
    ];
    const concurrentClaims = await Promise.allSettled(concurrentInputs.map((input) => claim(db, input)));
    const admittedIndex = concurrentClaims.findIndex((result) => result.status === "fulfilled");
    assert.ok(admittedIndex >= 0);
    assert.equal(concurrentClaims.filter((result) => result.status === "fulfilled").length, 1);
    const rejected = concurrentClaims.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    assert.equal((rejected?.reason as PgError).code, "55P03");
    await transition(db, {
      commandId: concurrentInputs[admittedIndex].commandId,
      reason: "test_cleanup",
      state: "failed",
    });

    assert.equal((await claim(db, {
      commandId: originalCommand,
      payload: "3".repeat(64),
      scope: SCOPE_B,
      session: SESSION_B,
    })).disposition, "started");
    await db.exec("reset role");

    await replaceRuntime(db);
    await db.exec("set role service_role");
    const sameIdAfterReprovision = await claim(db, {
      commandId: originalCommand,
      payload: "3".repeat(64),
      runtimeId: IDS.replacementRuntime,
      scope: SCOPE_B,
      session: SESSION_B,
    });
    assert.equal(sameIdAfterReprovision.disposition, "reused");
    assert.equal(sameIdAfterReprovision.state, "accepted");
    assert.equal(sameIdAfterReprovision.runtime_id, IDS.runtime);
    await expectPgError(
      () => claim(db, {
        commandId: nextCommand,
        payload: "4".repeat(64),
        runtimeId: IDS.replacementRuntime,
        scope: SCOPE_B,
        session: SESSION_B,
      }),
      "55P03",
    );

    await db.exec("reset role");
    await db.query(
      "update public.runtime_chat_commands set lease_expires_at = clock_timestamp() - interval '1 second' where command_id = $1::uuid",
      [originalCommand],
    );
    await db.exec("set role service_role");
    assert.deepEqual(await reconcile(db, originalCommand), { reconciled: true, state: "uncertain" });
    const sameIdUncertain = await claim(db, {
      commandId: originalCommand,
      payload: "3".repeat(64),
      runtimeId: IDS.replacementRuntime,
      scope: SCOPE_B,
      session: SESSION_B,
    });
    assert.equal(sameIdUncertain.disposition, "reused");
    assert.equal(sameIdUncertain.state, "uncertain");
    assert.equal(sameIdUncertain.runtime_id, IDS.runtime);

    const blocked = await claim(db, {
      commandId: nextCommand,
      payload: "4".repeat(64),
      runtimeId: IDS.replacementRuntime,
      scope: SCOPE_B,
      session: SESSION_B,
    });
    assert.equal(blocked.disposition, "blocked");
    assert.equal(blocked.blocking_command_id, originalCommand);
    assert.equal(blocked.runtime_id, IDS.runtime);

    await expectPgError(
      () => transition(db, {
        actor: "system",
        commandId: originalCommand,
        reason: "external_effects_checked",
        state: "resolved",
      }),
      "42501",
    );
    await expectPgError(
      () => transition(db, {
        actor: "user",
        commandId: originalCommand,
        reason: "wrong_reason",
        state: "resolved",
      }),
      "42501",
    );
    await transition(db, {
      actor: "user",
      commandId: originalCommand,
      reason: "external_effects_checked",
      state: "resolved",
    });
    await transition(db, {
      actor: "user",
      commandId: originalCommand,
      reason: "external_effects_checked",
      state: "resolved",
    });

    const admittedAfterReview = await claim(db, {
      commandId: nextCommand,
      payload: "4".repeat(64),
      runtimeId: IDS.replacementRuntime,
      scope: SCOPE_B,
      session: SESSION_B,
    });
    assert.equal(admittedAfterReview.disposition, "started");
    assert.equal(admittedAfterReview.runtime_id, IDS.replacementRuntime);
    await transition(db, { commandId: nextCommand, reason: "test_cleanup", state: "failed" });
    await db.exec("reset role");

    const snapshots = await db.query<{ command_id: string; runtime_id: string; state: string }>(
      `select command_id::text, runtime_id::text, state
       from public.runtime_chat_commands
       where command_id in ($1::uuid, $2::uuid)
       order by command_id`,
      [originalCommand, nextCommand],
    );
    assert.deepEqual(snapshots.rows, [
      { command_id: originalCommand, runtime_id: IDS.runtime, state: "resolved" },
      { command_id: nextCommand, runtime_id: IDS.replacementRuntime, state: "failed" },
    ]);
    const resolutionAudits = await db.query<{ count: number }>(
      `select count(*)::int as count from public.audit_events
       where event_type = 'runtime_chat_command.resolved' and object_id = $1`,
      [originalCommand],
    );
    assert.equal(resolutionAudits.rows[0].count, 1);
  } finally {
    await db.close();
  }
});

test("heartbeats, stopping, and stale reconciliation preserve one active writer", async () => {
  const db = await createMigratedDb();
  const stopCommand = "40000000-0000-4000-8000-000000000021";
  const afterStopCommand = "40000000-0000-4000-8000-000000000022";
  const staleStopCommand = "40000000-0000-4000-8000-000000000023";
  const blockedCommand = "40000000-0000-4000-8000-000000000024";
  try {
    await db.exec("set role service_role");
    await claim(db, {
      commandId: stopCommand,
      payload: "5".repeat(64),
      scope: SCOPE_C,
      session: SESSION_C,
    });
    await transition(db, {
      commandId: stopCommand,
      reason: "runtime_started",
      runId: "run_stop_control",
      state: "running",
    });
    await db.exec("reset role");
    await db.query(
      "update public.runtime_chat_commands set lease_expires_at = clock_timestamp() - interval '1 second' where command_id = $1::uuid",
      [stopCommand],
    );
    await db.exec("set role service_role");
    await transition(db, {
      commandId: stopCommand,
      reason: "heartbeat",
      runId: "run_stop_control",
      state: "running",
    });
    assert.deepEqual(await reconcile(db, stopCommand), { reconciled: false, state: "running" });
    await expectPgError(
      () => transition(db, { commandId: stopCommand, reason: "runtime_failed", state: "failed" }),
      "22023",
    );
    await transition(db, {
      commandId: stopCommand,
      reason: "user_stop_requested",
      runId: "run_stop_control",
      state: "stopping",
    });
    assert.deepEqual(await reconcile(db, stopCommand), { reconciled: false, state: "stopping" });
    await expectPgError(
      () => claim(db, {
        commandId: afterStopCommand,
        payload: "6".repeat(64),
        scope: SCOPE_C,
        session: SESSION_C,
      }),
      "55P03",
    );
    await transition(db, {
      commandId: stopCommand,
      reason: "runtime_stop_acknowledged",
      runId: "run_stop_control",
      state: "cancelled",
    });
    assert.equal((await claim(db, {
      commandId: afterStopCommand,
      payload: "6".repeat(64),
      scope: SCOPE_C,
      session: SESSION_C,
    })).disposition, "started");
    await transition(db, { commandId: afterStopCommand, reason: "test_cleanup", state: "failed" });

    await claim(db, {
      commandId: staleStopCommand,
      payload: "7".repeat(64),
      scope: SCOPE_D,
      session: SESSION_D,
    });
    await transition(db, {
      commandId: staleStopCommand,
      reason: "user_stop_requested",
      runId: "run_stale_stop",
      state: "stopping",
    });
    await db.exec("reset role");
    await db.query(
      "update public.runtime_chat_commands set lease_expires_at = clock_timestamp() - interval '1 second' where command_id = $1::uuid",
      [staleStopCommand],
    );
    await db.exec("set role service_role");
    assert.deepEqual(await reconcile(db, staleStopCommand), { reconciled: true, state: "uncertain" });
    assert.deepEqual(await reconcile(db, staleStopCommand), { reconciled: false, state: "uncertain" });
    const blocked = await claim(db, {
      commandId: blockedCommand,
      payload: "8".repeat(64),
      scope: SCOPE_D,
      session: SESSION_D,
    });
    assert.equal(blocked.disposition, "blocked");
    assert.equal(blocked.blocking_command_id, staleStopCommand);
    await db.exec("reset role");

    const staleAudits = await db.query<{ count: number }>(
      `select count(*)::int as count from public.audit_events
       where event_type = 'runtime_chat_command.uncertain'
         and object_id = $1
         and metadata ->> 'reason' = 'lease_expired'`,
      [staleStopCommand],
    );
    assert.equal(staleAudits.rows[0].count, 1);
  } finally {
    await db.close();
  }
});

test("terminal message pointers and unavailable-result reviews are database invariants", async () => {
  const db = await createMigratedDb();
  const resultCommand = "40000000-0000-4000-8000-000000000031";
  const failedCommand = "40000000-0000-4000-8000-000000000032";
  try {
    await db.exec("set role service_role");
    await claim(db, {
      commandId: resultCommand,
      payload: "9".repeat(64),
      scope: SCOPE_A,
      session: SESSION_A,
    });
    await expectPgError(
      () => transition(db, {
        assistantMessageId: "msg_too_early",
        commandId: resultCommand,
        state: "running",
      }),
      "22023",
    );
    await expectPgError(() => review(db, resultCommand), "22023");
    await expectPgError(
      () => transition(db, { commandId: resultCommand, state: "succeeded" }),
      "22023",
    );

    await db.exec("reset role");
    await expectPgError(
      () => db.query(
        "update public.runtime_chat_commands set state = 'succeeded' where command_id = $1::uuid",
        [resultCommand],
      ),
      "23514",
    );
    await db.exec("set role service_role");
    await transition(db, {
      assistantMessageId: "msg_exact_answer",
      commandId: resultCommand,
      reason: "runtime_terminal_event",
      runId: "run_exact_turn",
      state: "succeeded",
    });
    await expectPgError(
      () => transition(db, {
        assistantMessageId: "msg_different_answer",
        commandId: resultCommand,
        runId: "run_exact_turn",
        state: "succeeded",
      }),
      "22023",
    );
    await expectPgError(() => review(db, resultCommand, "wrong_reason"), "22023");
    const firstReview = await review(db, resultCommand);
    assert.equal(firstReview.recorded, true);
    assert.equal(firstReview.state, "succeeded");
    assert.equal(firstReview.assistant_message_id, "msg_exact_answer");
    assert.ok(firstReview.reviewed_at);
    const repeatedReview = await review(db, resultCommand);
    assert.equal(repeatedReview.recorded, false);
    assert.equal(repeatedReview.reviewed_at, firstReview.reviewed_at);

    await claim(db, {
      commandId: failedCommand,
      payload: "a".repeat(64),
      scope: SCOPE_B,
      session: SESSION_B,
    });
    await transition(db, { commandId: failedCommand, reason: "test_failure", state: "failed" });
    await db.exec("reset role");

    await expectPgError(
      () => db.query(
        "update public.runtime_chat_commands set assistant_message_id = null where command_id = $1::uuid",
        [resultCommand],
      ),
      "23514",
    );
    await expectPgError(
      () => db.query(
        "update public.runtime_chat_commands set reviewed_at = clock_timestamp() where command_id = $1::uuid",
        [failedCommand],
      ),
      "23514",
    );
    const terminal = await db.query<{
      assistant_message_id: string;
      reviewed_at: string;
      runtime_run_id: string;
      state: string;
    }>(
      `select state, runtime_run_id, assistant_message_id, reviewed_at::text
       from public.runtime_chat_commands where command_id = $1::uuid`,
      [resultCommand],
    );
    assert.equal(terminal.rows[0].state, "succeeded");
    assert.equal(terminal.rows[0].runtime_run_id, "run_exact_turn");
    assert.equal(terminal.rows[0].assistant_message_id, "msg_exact_answer");
    assert.ok(terminal.rows[0].reviewed_at);
    const reviewAudits = await db.query<{ actor_type: string; count: number; reason: string }>(
      `select count(*)::int as count, min(actor_type) as actor_type,
              min(metadata ->> 'reason') as reason
       from public.audit_events
       where event_type = 'runtime_chat_command.reviewed' and object_id = $1`,
      [resultCommand],
    );
    assert.deepEqual(reviewAudits.rows[0], {
      actor_type: "user",
      count: 1,
      reason: "result_unavailable_checked",
    });
  } finally {
    await db.close();
  }
});
