import { AppShell } from "@/components/app-shell";
import { canManageCompanyBrain } from "@/lib/hermes/company-brain-access";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { canUseJobHunt } from "@/lib/hermes/job-hunt-access";
import { personalAgentName, readPersonalAgentSetup } from "@/lib/hermes/personal-agent";
import { previewMode, previewVariant, PREVIEW_IDENTITY } from "@/lib/hermes/preview";
import { getPersonalRuntimeState } from "@/lib/hermes/runtime-queue";
import { createClient } from "@/lib/supabase/server";
import { hasSupabaseConfig } from "@/lib/supabase/config";

export default async function HubLayout({ children }: { children: React.ReactNode }) {
  const identity = hasSupabaseConfig ? await requireDashboardIdentity() : PREVIEW_IDENTITY;
  // Everything below depends only on `identity`, so it is one round-trip wave
  // rather than four sequential Supabase calls on every hub navigation.
  // In preview the runtime state is a fixture, so the shell reflects whichever
  // variant is selected instead of always looking like a brand-new account.
  // The Learning review inbox is operator-only; surfacing the nav entry to
  // everyone (as before it was simply orphaned) would 404 for non-operators.
  // Job Hunt is invitation-only during rollout; the nav entry follows the same
  // allowlist the page and its routes enforce, so it never links to a 404.
  const [personalRuntime, personalSetup, isOperator, jobHuntEnabled] = await Promise.all([
    hasSupabaseConfig || previewMode ? getPersonalRuntimeState(identity) : null,
    hasSupabaseConfig
      ? createClient().then((supabase) => readPersonalAgentSetup(supabase, identity.userId))
      : null,
    hasSupabaseConfig ? canManageCompanyBrain(identity) : false,
    canUseJobHunt(identity),
  ]);
  const viewer = {
    displayName: identity.displayName,
    email: identity.email,
    personalSaadReady: personalRuntime?.status === "ready",
    personalSaadName: personalAgentName(personalSetup),
    role: identity.role,
    isOperator,
    jobHuntEnabled,
  };
  return (
    <AppShell
      previewMode={!hasSupabaseConfig}
      previewVariant={previewMode ? await previewVariant() : null}
      viewer={viewer}
    >
      {children}
    </AppShell>
  );
}
