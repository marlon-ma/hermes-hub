// Isomorphic half of the local UI preview: the variant vocabulary, shared by
// the server loaders (lib/hermes/preview.ts) and the client-side switcher.
// Deliberately free of "server-only" and of any Node import so the switcher can
// use it — everything that touches cookies or env lives in preview.ts.

export const PREVIEW_VARIANTS = ["fresh", "provisioning", "failed", "ready"] as const;

export type PreviewVariant = (typeof PREVIEW_VARIANTS)[number];

export const PREVIEW_COOKIE = "hermes_preview_variant";

export const PREVIEW_VARIANT_LABELS: Record<PreviewVariant, string> = {
  fresh: "No Saad yet",
  provisioning: "Provisioning",
  failed: "Provisioning failed",
  ready: "Saad ready",
};

export function isPreviewVariant(value: string | undefined): value is PreviewVariant {
  return Boolean(value) && (PREVIEW_VARIANTS as readonly string[]).includes(value as string);
}
