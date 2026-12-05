import "server-only";
import { cache } from "react";
import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

// cache(): the hub layout and several pages ask this in the same request. The
// identity object is itself request-cached, so its reference is a stable key.
export const canManageCompanyBrain = cache(async (identity: DashboardIdentity) => {
  if (identity.userId === "local-preview-user") {
    return process.env.NODE_ENV !== "production"
      && process.env.HERMES_ALLOW_INSECURE_LOCAL_PREVIEW === "true";
  }

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("organization_capability_grants")
    .select("capability")
    .eq("organization_id", identity.organizationId)
    .eq("user_id", identity.userId)
    .eq("capability", "company_brain_operator")
    .maybeSingle();

  if (error) return false;
  return data?.capability === "company_brain_operator";
});

export async function requireCompanyBrainOperator() {
  const identity = await requireDashboardIdentity();
  if (!await canManageCompanyBrain(identity)) {
    throw new DashboardAuthError("Company Brain operator access is required.", 403);
  }
  return identity;
}
