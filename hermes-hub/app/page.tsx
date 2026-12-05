import { redirect } from "next/navigation";
import { readPersonalAgentSetup } from "@/lib/hermes/personal-agent";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { hasSupabaseConfig } from "@/lib/supabase/config";
import { createClient } from "@/lib/supabase/server";

// The bare entry point. A brand-new employee has never touched the My Saad
// wizard, so send them there instead of dropping them in company Ask Stack
// with no hint that a personal agent exists — the "onboarding is inverted"
// gap from the review. Anyone who has started setup (or on any error) falls
// through to /home, which stays reachable from the nav regardless.
export default async function IndexPage() {
  if (hasSupabaseConfig) {
    try {
      const identity = await requireDashboardIdentity();
      const setup = await readPersonalAgentSetup(await createClient(), identity.userId);
      if (!setup) redirect("/my-saad");
    } catch (error) {
      // `redirect` throws a control-flow signal — let it propagate. Anything
      // else (auth edge, transient DB) must not block entry.
      if (error && typeof error === "object" && "digest" in error
        && typeof (error as { digest?: unknown }).digest === "string"
        && (error as { digest: string }).digest.startsWith("NEXT_REDIRECT")) {
        throw error;
      }
    }
  }
  redirect("/home");
}
