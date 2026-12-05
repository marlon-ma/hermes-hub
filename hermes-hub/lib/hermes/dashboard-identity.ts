import "server-only";
import { cache } from "react";
import { headers } from "next/headers";
import { channelBearer } from "@/lib/hermes/channel-auth";
import { hasSupabaseConfig } from "@/lib/supabase/config";
import { createClient } from "@/lib/supabase/server";

export type MembershipRole = "employee" | "admin" | "security_admin";

export type DashboardIdentity = {
  displayName: string;
  email: string;
  organizationId: string;
  userId: string;
  /** The caller's membership role. Optional so existing callers are unaffected. */
  role?: MembershipRole;
};

export class DashboardAuthError extends Error {
  constructor(message: string, public readonly status = 401) {
    super(message);
    this.name = "DashboardAuthError";
  }
}

// cache(): the layout, the page, and any nested server component all ask for
// the caller's identity on every navigation — without dedup that is two
// Supabase round-trips (claims + membership) times each caller, in series,
// before a single byte of UI. One resolution per request is the correct amount.
export const requireDashboardIdentity = cache(async (): Promise<DashboardIdentity> => {
  if (!hasSupabaseConfig) {
    if (
      process.env.NODE_ENV !== "production" &&
      process.env.HERMES_ALLOW_INSECURE_LOCAL_PREVIEW === "true"
    ) {
      return {
        displayName: "Preview User",
        email: "preview@example.com",
        organizationId: "00000000-0000-4000-8000-000000000001",
        userId: "local-preview-user",
        role: "admin",
      };
    }
    throw new DashboardAuthError("Sign in through the Stack workspace to use Saad.");
  }

  const authorization = (await headers()).get("authorization");
  let bearer: string | undefined;
  try { bearer = channelBearer(authorization); }
  catch { throw new DashboardAuthError("Your session is no longer valid."); }
  const supabase = await createClient();
  const { data: claimsData, error: claimsError } = await supabase.auth.getClaims(bearer);
  const claims = claimsData?.claims as Record<string, unknown> | undefined;
  const userId = claims?.sub;
  if (claimsError || typeof userId !== "string") {
    throw new DashboardAuthError("Your session is no longer valid.");
  }

  // One active membership is the norm today, but `maybeSingle()` turns a second
  // one into an error, and this runs on every authenticated request — so the
  // first person who belongs to two organizations would be locked out of the
  // whole product with a "your access is not active" message that is not true.
  // Take the oldest active membership instead: deterministic, and it keeps the
  // original workspace as home if a second is ever added.
  const { data: memberships, error: membershipError } = await supabase
    .from("memberships")
    .select("organization_id, role, created_at")
    .eq("user_id", userId)
    .eq("status", "active")
    .order("created_at", { ascending: true })
    .limit(1);

  const membership = memberships?.[0];
  if (membershipError || !membership) {
    throw new DashboardAuthError("Your Stack workspace access is not active.", 403);
  }

  const email = typeof claims?.email === "string" ? claims.email : "Stack employee";
  const metadata = claims?.user_metadata && typeof claims.user_metadata === "object"
    ? claims.user_metadata as Record<string, unknown>
    : {};
  const metadataName = [metadata.full_name, metadata.name, metadata.display_name]
    .find((value) => typeof value === "string" && value.trim()) as string | undefined;
  const emailName = email.includes("@") ? email.split("@", 1)[0] : "Stack employee";
  const displayName = metadataName?.trim() || emailName
    .split(/[._-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");

  const role = membership.role as MembershipRole | undefined;

  return { displayName, email, organizationId: membership.organization_id, userId, role };
});
