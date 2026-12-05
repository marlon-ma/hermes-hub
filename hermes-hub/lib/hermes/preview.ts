import "server-only";
import { cookies } from "next/headers";
import { isPreviewVariant, PREVIEW_COOKIE, type PreviewVariant } from "@/lib/hermes/preview-variants";
import { hasSupabaseConfig } from "@/lib/supabase/config";

export type { PreviewVariant } from "@/lib/hermes/preview-variants";
export {
  PREVIEW_COOKIE,
  PREVIEW_VARIANT_LABELS,
  PREVIEW_VARIANTS,
} from "@/lib/hermes/preview-variants";

// Local UI preview. Lets every screen be reached without Supabase, a login, or
// a reachable runtime bridge — including the states that only exist *after*
// My Saad is provisioned, which are otherwise invisible on a laptop.
//
// Three independent conditions, all required. Production can never enter this
// mode: NODE_ENV is checked directly, and every deploy target sets it.
export const previewMode =
  !hasSupabaseConfig &&
  process.env.NODE_ENV !== "production" &&
  process.env.HERMES_ALLOW_INSECURE_LOCAL_PREVIEW === "true";

/** Defaults to "ready" — the populated app is what a laptop cannot otherwise
 *  reach. Pick "No Saad yet" in the switcher to get the setup wizard back. */
export async function previewVariant(): Promise<PreviewVariant> {
  if (!previewMode) return "ready";
  const store = await cookies();
  const value = store.get(PREVIEW_COOKIE)?.value;
  return isPreviewVariant(value) ? value : "ready";
}

export const PREVIEW_IDENTITY = {
  displayName: "Preview User",
  email: "preview@example.com",
  organizationId: "00000000-0000-4000-8000-000000000001",
  userId: "local-preview-user",
  role: "admin" as const,
};
