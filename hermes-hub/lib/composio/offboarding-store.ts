// Concrete service-role wiring for the ordered personal Composio offboarding
// (lib/composio/offboarding.ts). This is the production half of the injected
// interfaces: a `ComposioOffboardingStore` over the RLS-bypassing Supabase
// client, plus a `ComposioOffboardingClient` bound to one user's DERIVED
// Composio identity.
//
// Security posture (mirrors createSupabaseConnectStore in ./connect.ts):
// - The service role bypasses RLS, so EVERY query below filters by user_id
//   explicitly — that filter IS the ownership boundary and must never be
//   dropped. A mis-scoped userId can therefore never read, freeze, or delete
//   another user's rows (the cross-user contract in ./offboarding.test.ts and
//   ./offboarding-store.test.ts pins this).
// - The client wrapper re-derives nothing from browser input: it is pre-bound
//   to the caller-computed `derivedComposioUserId` (derivePersonalComposioUserId,
//   ./identity.ts). PersonalComposioClient.deleteConnectedAccount re-fetches the
//   account and throws on a foreign owner, so even a wrong id can never delete
//   another user's connection. The raw Hermes uuid never reaches Composio.
// - Store failures THROW (the caller's offboarding queue retries the whole
//   call); remote failures are the offboarding function's concern, recorded in
//   the tombstone.

import type { SupabaseClient } from "@supabase/supabase-js";

import type { PersonalComposioClient } from "./client.ts";
import type {
  ComposioOffboardingClient,
  ComposioOffboardingStore,
  OffboardingAccountRow,
  OffboardingTriggerRow,
} from "./offboarding.ts";

const ACCOUNTS_TABLE = "personal_composio_accounts";
const TRIGGERS_TABLE = "personal_composio_triggers";
const SESSIONS_TABLE = "personal_composio_sessions";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function storeFailed(step: string): Error {
  // Deliberately carries no ids: it lands in the caller's retry logs.
  return new Error(`Personal Composio offboarding store failed at ${step}`);
}

/** The client surface the offboarding wrapper actually needs. */
type OffboardingComposio = Pick<
  PersonalComposioClient,
  "deleteTrigger" | "deleteConnectedAccount"
>;

/**
 * Builds the concrete store + ownership-bound remote for one user's ordered
 * offboarding sweep.
 *
 * @param supabase              A service-role (RLS-bypassing) Supabase client.
 * @param composio              A PersonalComposioClient (its account-touching
 *                              methods re-verify ownership upstream).
 * @param derivedComposioUserId The user's `cmp_p_…` identity — the ONLY user
 *                              scoping that ever reaches Composio.
 */
export function createSupabaseComposioOffboardingStore(
  supabase: SupabaseClient,
  composio: OffboardingComposio,
  derivedComposioUserId: string,
): { store: ComposioOffboardingStore; client: ComposioOffboardingClient } {
  const store: ComposioOffboardingStore = {
    async disableAccounts(userId, runtimeId) {
      const { data, error } = await supabase
        .from(ACCOUNTS_TABLE)
        .update({ status: "disabled" })
        .eq("user_id", userId)
        .eq("runtime_id", runtimeId)
        .neq("status", "disabled")
        .select("id");
      if (error) throw storeFailed("disableAccounts");
      return (data ?? []).length;
    },

    async listTriggers(userId, runtimeId): Promise<OffboardingTriggerRow[]> {
      const { data, error } = await supabase
        .from(TRIGGERS_TABLE)
        .select("id,connected_account_id,composio_trigger_id")
        .eq("user_id", userId)
        .eq("runtime_id", runtimeId);
      if (error) throw storeFailed("listTriggers");
      return (data ?? []).filter(isRecord).map((row) => ({
        rowId: String(row.id),
        connectedAccountId: String(row.connected_account_id),
        composioTriggerId:
          typeof row.composio_trigger_id === "string" ? row.composio_trigger_id : null,
      }));
    },

    async disableTrigger(userId, rowId) {
      const { error } = await supabase
        .from(TRIGGERS_TABLE)
        .update({ enabled: false })
        .eq("id", rowId)
        .eq("user_id", userId);
      if (error) throw storeFailed("disableTrigger");
    },

    async deleteTriggerRow(userId, rowId) {
      const { error } = await supabase
        .from(TRIGGERS_TABLE)
        .delete()
        .eq("id", rowId)
        .eq("user_id", userId);
      if (error) throw storeFailed("deleteTriggerRow");
    },

    async listAccounts(userId, runtimeId): Promise<OffboardingAccountRow[]> {
      const { data, error } = await supabase
        .from(ACCOUNTS_TABLE)
        .select("id,connected_account_id,status")
        .eq("user_id", userId)
        .eq("runtime_id", runtimeId);
      if (error) throw storeFailed("listAccounts");
      return (data ?? []).filter(isRecord).map((row) => ({
        rowId: String(row.id),
        connectedAccountId: String(row.connected_account_id),
        status: String(row.status),
      }));
    },

    async deleteAccountRow(userId, rowId) {
      const { error } = await supabase
        .from(ACCOUNTS_TABLE)
        .delete()
        .eq("id", rowId)
        .eq("user_id", userId);
      if (error) throw storeFailed("deleteAccountRow");
    },

    async deleteSessionRow(userId, runtimeId) {
      const { data, error } = await supabase
        .from(SESSIONS_TABLE)
        .delete()
        .eq("runtime_id", runtimeId)
        .eq("user_id", userId)
        .select("runtime_id");
      if (error) throw storeFailed("deleteSessionRow");
      return (data ?? []).length;
    },
  };

  const client: ComposioOffboardingClient = {
    deleteTrigger: (composioTriggerId) => composio.deleteTrigger(composioTriggerId),
    // deleteConnectedAccount re-fetches and ownership-verifies against the
    // derived id upstream before the remote DELETE (revoke is folded in there),
    // so no separate revokeConnectedAccount is wired.
    deleteConnectedAccount: (connectedAccountId) =>
      composio.deleteConnectedAccount(connectedAccountId, derivedComposioUserId),
  };

  return { store, client };
}
