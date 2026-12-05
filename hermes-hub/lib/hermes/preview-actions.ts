"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { previewMode } from "@/lib/hermes/preview";
import { isPreviewVariant, PREVIEW_COOKIE } from "@/lib/hermes/preview-variants";

/** Switches the local UI preview state. No-ops unless preview mode is on, so
 *  this is inert in any real deployment even though it is a public action. */
export async function setPreviewVariant(variant: string) {
  if (!previewMode || !isPreviewVariant(variant)) return;

  const store = await cookies();
  store.set(PREVIEW_COOKIE, variant, {
    httpOnly: false,
    maxAge: 2_592_000,
    path: "/",
    sameSite: "lax",
  });

  // /my-saad redirects away once the variant is "ready", and /office and
  // /browser redirect to /my-saad when it is not. Landing on /home means
  // switching never dead-ends on a page the new variant hides.
  redirect("/home");
}
