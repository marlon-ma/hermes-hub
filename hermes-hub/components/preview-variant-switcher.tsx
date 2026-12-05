"use client";

import { ChevronDown } from "lucide-react";
import { useEffect, useRef, useState, useTransition } from "react";
import { setPreviewVariant } from "@/lib/hermes/preview-actions";
import {
  PREVIEW_VARIANTS,
  PREVIEW_VARIANT_LABELS,
  type PreviewVariant,
} from "@/lib/hermes/preview-variants";

// Local UI preview only — AppShell renders this only when previewMode is on,
// which production can never enter. Writing the cookie from the client keeps
// this out of the server bundle entirely; the loaders read it on the next
// render, so router.refresh() is all that is needed to re-fetch every page.
export function PreviewVariantSwitcher({ variant }: { variant: PreviewVariant }) {
  const [open, setOpen] = useState(false);
  const [isPending, startTransition] = useTransition();
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  function select(next: PreviewVariant) {
    setOpen(false);
    startTransition(() => setPreviewVariant(next));
  }

  return (
    <div className="preview-switcher" ref={rootRef}>
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        className="preview-pill preview-pill-button"
        onClick={() => setOpen((value) => !value)}
        type="button"
      >
        UI preview · {PREVIEW_VARIANT_LABELS[variant]}
        <ChevronDown aria-hidden="true" size={13} />
      </button>
      {open ? (
        <div className="preview-switcher-menu" role="menu">
          <p>Preview state</p>
          {PREVIEW_VARIANTS.map((entry) => (
            <button
              aria-checked={entry === variant}
              data-active={entry === variant}
              disabled={isPending}
              key={entry}
              onClick={() => select(entry)}
              role="menuitemradio"
              type="button"
            >
              {PREVIEW_VARIANT_LABELS[entry]}
            </button>
          ))}
          <small>Fixtures only. No Supabase, no runtime bridge.</small>
        </div>
      ) : null}
    </div>
  );
}
