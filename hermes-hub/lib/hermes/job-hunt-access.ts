import "server-only";

import { cache } from "react";
import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { DashboardAuthError } from "@/lib/hermes/dashboard-identity";
import { previewMode } from "@/lib/hermes/preview";
import { hasSupabaseConfig } from "@/lib/supabase/config";
import { createClient } from "@/lib/supabase/server";

/**
 * Job Hunt is open to named accounts while it rolls out.
 *
 * `job_hunt_allowlist` is the boundary — its RLS gate is what actually stops a
 * profile or a run being created — and this reads the same table so the tab
 * and its routes agree with the database instead of guessing. The row policy
 * only ever returns the caller's own row, so "did I get a row back" is the
 * whole question.
 *
 * cache(): the hub layout and the Job Hunt pages ask this in the same request.
 * The identity object is itself request-cached, so its reference is a stable key.
 */
export const canUseJobHunt = cache(async (identity: DashboardIdentity): Promise<boolean> => {
  // The local preview has no database and no login; gating it would leave the
  // page unreachable in the one place it is meant to be inspectable.
  if (previewMode) return true;
  if (!hasSupabaseConfig || !identity.email) return false;
  try {
    const supabase = await createClient();
    const { data } = await supabase.from("job_hunt_allowlist").select("email").limit(1);
    return Boolean(data && data.length > 0);
  } catch {
    // Fail closed: an unreadable allowlist is not permission.
    return false;
  }
});

/**
 * The route guard. Throws the same error shape every Job Hunt route already
 * catches, as a 404 rather than a 403 — an account that cannot use the feature
 * has no reason to learn that it exists.
 */
export async function requireJobHuntAccess(identity: DashboardIdentity): Promise<void> {
  if (await canUseJobHunt(identity)) return;
  throw new DashboardAuthError("Not found.", 404);
}
