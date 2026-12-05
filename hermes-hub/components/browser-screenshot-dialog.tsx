"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { Download, ExternalLink, X } from "lucide-react";
import { useEffect, useMemo } from "react";

export type BrowserScreenshot = {
  base64: string;
  /** Image format as reported by the browser worker ("jpeg" | "png"). */
  format: string;
  action: string;
  createdAt: string;
  /** Page URL at capture time, when the worker recorded one. */
  pageUrl?: string;
  bytes?: number;
};

function mime(format: string) {
  return format === "png" ? "image/png" : "image/jpeg";
}

function fileName(shot: BrowserScreenshot) {
  const stamp = shot.createdAt.replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
  return `browser-${shot.action}-${stamp}.${shot.format === "png" ? "png" : "jpg"}`;
}

/**
 * Full-size viewer for a browser action's screenshot. The worker returns the
 * image inline as base64; a blob URL is minted while the dialog is open so
 * "Open in new tab" and "Download" work (browsers refuse top-level navigation
 * to data: URLs) and revoked on close.
 */
export function BrowserScreenshotDialog({ shot, onClose }: { shot: BrowserScreenshot | null; onClose: () => void }) {
  const dataUrl = useMemo(() => (shot ? `data:${mime(shot.format)};base64,${shot.base64}` : null), [shot]);
  // Minted per screenshot; revoked when the shot changes or the dialog unmounts.
  const blobUrl = useMemo(() => {
    if (!shot) return null;
    try {
      const bytes = Uint8Array.from(atob(shot.base64), (char) => char.charCodeAt(0));
      return URL.createObjectURL(new Blob([bytes], { type: mime(shot.format) }));
    } catch {
      return null;
    }
  }, [shot]);
  useEffect(() => () => { if (blobUrl) URL.revokeObjectURL(blobUrl); }, [blobUrl]);

  if (!shot || !dataUrl) return null;
  const taken = new Date(shot.createdAt);
  const size = typeof shot.bytes === "number" ? ` · ${Math.round(shot.bytes / 1024)} KB` : "";
  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog-content browser-shot-dialog" aria-describedby={undefined}>
          <div className="browser-shot-head">
            <div className="browser-shot-copy">
              <Dialog.Title className="browser-shot-title">Screenshot</Dialog.Title>
              <p className="browser-shot-meta">
                <time dateTime={shot.createdAt}>{taken.toLocaleString()}</time>{size}
                {shot.pageUrl ? <> · <span className="browser-shot-url" title={shot.pageUrl}>{shot.pageUrl}</span></> : null}
              </p>
            </div>
            <div className="browser-shot-actions">
              {blobUrl ? (
                <>
                  <a className="secondary-button" href={blobUrl} rel="noreferrer" target="_blank"><ExternalLink aria-hidden="true" size={14} /> Open in new tab</a>
                  <a className="secondary-button" download={fileName(shot)} href={blobUrl}><Download aria-hidden="true" size={14} /> Download</a>
                </>
              ) : null}
              <Dialog.Close asChild>
                <button aria-label="Close screenshot" className="icon-button" type="button"><X aria-hidden="true" size={17} /></button>
              </Dialog.Close>
            </div>
          </div>
          <figure className="browser-shot-figure">
            {/* eslint-disable-next-line @next/next/no-img-element -- inline base64 from the worker; next/image cannot optimize data URIs */}
            <img alt={`${shot.action} screenshot${shot.pageUrl ? ` of ${shot.pageUrl}` : ""}`} className="browser-shot-image" src={dataUrl} />
          </figure>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
