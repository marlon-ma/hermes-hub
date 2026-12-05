// Hub-side ordered Composio offboarding (plan Task 15, security invariant 12).
//
// offboardPersonalComposio tears down ONE user's Personal Composio surface in
// a strict order, so a live provider grant can never outlast its control-plane
// visibility:
//
//   1. freeze   — every personal_composio_accounts row -> status 'disabled'
//                 (execution paths that check status stop selecting them).
//   2. triggers — disable + remote-delete + row-delete every
//                 personal_composio_triggers row (events stop firing before
//                 any account is revoked, so no orphan webhook window).
//   3. accounts — remote revoke -> delete each connected account (404s are
//                 tolerated: already-gone remote state is success), then
//                 delete the local row.
//   4. session  — delete the personal_composio_sessions row.
//   5. tombstone — a non-sensitive summary: sha256 digest of the user id
//                 (NEVER the raw uuid — security prime directive: tombstones
//                 land in logs and retry queues), counts, failures.
//
// Composio-unavailable-safe: any REMOTE failure is recorded in failures[] and
// the sweep CONTINUES with the remaining rows. A row whose remote cleanup
// failed is kept locally so a re-run retries exactly the remainder — the
// function is idempotent and convergent on re-run. Local store failures throw:
// the caller's queue retries the whole call.
//
// Ordering with the worker half (runtime-worker/personal_offboarding.py):
// THIS function is the "Hub-side revocation FIRST" half. It must complete
// (or at least run) before the container/credential teardown the Python
// worker performs for the same runtime. The trigger point today is the
// admin route app/api/company-settings/offboard/route.ts, which calls the
// request_personal_offboarding RPC that enqueues the worker row — that route
// is where this function gets wired in.
//
// Dependency injection: `store` is the control-plane persistence interface
// (Supabase service-role in production, a fake in tests) and `client` is an
// ownership-verified Composio remote — a thin wrapper over
// PersonalComposioClient (./client.ts) pre-bound to this user's DERIVED
// Composio identity (derivePersonalComposioUserId, ./identity.ts), e.g.:
//
//   const remote: ComposioOffboardingClient = {
//     deleteTrigger: (id) => composio.deleteTrigger(id),
//     deleteConnectedAccount: (id) =>
//       composio.deleteConnectedAccount(id, derivedUserId),
//   };
//
// PersonalComposioClient.deleteConnectedAccount re-fetches the account and
// throws ComposioOwnershipError on a foreign owner, so a mis-scoped store row
// can still never delete another user's connection. The raw Hermes uuid never
// reaches the wrapper and therefore never reaches Composio.

import { createHash } from "node:crypto";

// ---- injected interfaces -------------------------------------------------

/** One personal_composio_accounts row, minimally projected. */
export interface OffboardingAccountRow {
  /** Local row id (uuid). */
  rowId: string;
  /** Composio connected-account id (the remote handle). */
  connectedAccountId: string;
  status: string;
}

/** One personal_composio_triggers row, minimally projected. */
export interface OffboardingTriggerRow {
  rowId: string;
  connectedAccountId: string;
  /** Remote Composio trigger-instance id; null if never registered remotely. */
  composioTriggerId: string | null;
}

/**
 * Control-plane persistence. Every method is scoped by the owning userId
 * (and runtimeId where applicable): an implementation MUST filter by owner,
 * and the cross-user test in ./offboarding.test.ts pins that contract.
 * Implementations must be idempotent: deleting an absent row is a no-op.
 */
export interface ComposioOffboardingStore {
  /** Freeze: mark all of the user's account rows status='disabled'. Returns rows touched. */
  disableAccounts(userId: string, runtimeId: string): Promise<number>;
  listTriggers(userId: string, runtimeId: string): Promise<OffboardingTriggerRow[]>;
  /** Mark one trigger row enabled=false. */
  disableTrigger(userId: string, rowId: string): Promise<void>;
  deleteTriggerRow(userId: string, rowId: string): Promise<void>;
  listAccounts(userId: string, runtimeId: string): Promise<OffboardingAccountRow[]>;
  deleteAccountRow(userId: string, rowId: string): Promise<void>;
  /** Delete the runtime's session row. Returns rows deleted (0 when absent). */
  deleteSessionRow(userId: string, runtimeId: string): Promise<number>;
}

/**
 * Ownership-verified Composio remote, pre-bound to this user's derived
 * Composio identity (see module header). `revokeConnectedAccount` is optional
 * because Composio's DELETE /connected_accounts/{id} revokes the provider
 * grant as part of deletion; when a distinct revoke endpoint is wired it is
 * called first.
 */
export interface ComposioOffboardingClient {
  deleteTrigger(composioTriggerId: string): Promise<void>;
  revokeConnectedAccount?(connectedAccountId: string): Promise<void>;
  deleteConnectedAccount(connectedAccountId: string): Promise<void>;
}

// ---- result shape --------------------------------------------------------

export interface ComposioOffboardingFailure {
  step: "triggers" | "accounts" | "session";
  /** Composio-side id (trigger instance / connected account) — never a Hermes uuid. */
  target: string;
  message: string;
}

export interface ComposioOffboardingTombstone {
  /** sha256 hex digest of the Hermes auth user id. Never the raw uuid. */
  userDigest: string;
  counts: {
    accountsFrozen: number;
    triggersDeleted: number;
    accountsDeleted: number;
    sessionsDeleted: number;
  };
  failures: ComposioOffboardingFailure[];
  /** True when every remote and local deletion converged this run. */
  complete: boolean;
}

// ---- helpers -------------------------------------------------------------

/** Remote already gone — offboarding treats that as success. */
function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { status?: unknown }).status === 404
  );
}

function failureMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  // Belt-and-braces: a message must never smuggle a raw uuid into the
  // tombstone (which is designed to be loggable).
  return raw.replace(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
    "<uuid>",
  );
}

function requireNonEmpty(value: string, name: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`offboardPersonalComposio: ${name} must be a non-empty string`);
  }
}

// ---- the ordered offboarding ---------------------------------------------

export interface OffboardPersonalComposioInput {
  client: ComposioOffboardingClient;
  store: ComposioOffboardingStore;
  /** Hermes auth user id (raw uuid — digested before it enters the tombstone). */
  userId: string;
  runtimeId: string;
}

export async function offboardPersonalComposio(
  input: OffboardPersonalComposioInput,
): Promise<ComposioOffboardingTombstone> {
  const { client, store, userId, runtimeId } = input;
  requireNonEmpty(userId, "userId");
  requireNonEmpty(runtimeId, "runtimeId");

  const failures: ComposioOffboardingFailure[] = [];
  const counts = {
    accountsFrozen: 0,
    triggersDeleted: 0,
    accountsDeleted: 0,
    sessionsDeleted: 0,
  };

  // (1) Freeze: no execution path may select these accounts from here on.
  counts.accountsFrozen = await store.disableAccounts(userId, runtimeId);

  // (2) Triggers: disable, remote-delete, then (only on remote success or
  // remote-absent) delete the row. A failed remote delete keeps the row so a
  // re-run retries it.
  for (const trigger of await store.listTriggers(userId, runtimeId)) {
    await store.disableTrigger(userId, trigger.rowId);
    if (trigger.composioTriggerId !== null) {
      try {
        await client.deleteTrigger(trigger.composioTriggerId);
      } catch (error) {
        if (!isNotFound(error)) {
          failures.push({
            step: "triggers",
            target: trigger.composioTriggerId,
            message: failureMessage(error),
          });
          continue; // keep the row; the re-run picks it up
        }
      }
    }
    await store.deleteTriggerRow(userId, trigger.rowId);
    counts.triggersDeleted += 1;
  }

  // (3) Accounts: remote revoke -> delete (404-tolerant), then row delete.
  for (const account of await store.listAccounts(userId, runtimeId)) {
    let remoteGone = false;
    try {
      if (client.revokeConnectedAccount !== undefined) {
        try {
          await client.revokeConnectedAccount(account.connectedAccountId);
        } catch (error) {
          if (!isNotFound(error)) throw error;
        }
      }
      try {
        await client.deleteConnectedAccount(account.connectedAccountId);
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
      remoteGone = true;
    } catch (error) {
      failures.push({
        step: "accounts",
        target: account.connectedAccountId,
        message: failureMessage(error),
      });
    }
    if (remoteGone) {
      await store.deleteAccountRow(userId, account.rowId);
      counts.accountsDeleted += 1;
    }
  }

  // (4) Session row last among the data-plane records: while account cleanup
  // is still retrying, the session mapping stays visible to the retry queue.
  counts.sessionsDeleted = await store.deleteSessionRow(userId, runtimeId);

  // (5) Tombstone: digest, counts, failures — nothing raw.
  return {
    userDigest: createHash("sha256").update(userId, "utf8").digest("hex"),
    counts,
    failures,
    complete: failures.length === 0,
  };
}
