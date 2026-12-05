"use client";

import { useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { Pill } from "@/components/ui";
import type { BrowserAction, BrowserSession } from "@/lib/hermes/browser-control";
import { BrowserScreenshotDialog, type BrowserScreenshot } from "@/components/browser-screenshot-dialog";
import { recentActionLabel } from "@/lib/browser-experience";

export function BrowserActionHistory({ session }: { session: BrowserSession }) {
  const [openShot, setOpenShot] = useState<BrowserScreenshot | null>(null);
  const [actions, setActions] = useState<BrowserAction[] | null>(null);
  const [loadedTotal, setTotal] = useState<number | undefined>();
  const total = session.actionCount === undefined && loadedTotal === undefined ? undefined : Math.max(session.actionCount ?? 0, loadedTotal ?? 0);
  const [nextOffset, setNextOffset] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const shown = actions ?? session.actions;
  async function load(offset: number) {
    if (pendingRef.current) return;
    pendingRef.current = true; setPending(true); setError(null);
    try {
      const response = await fetch(`/api/browser/sessions/${session.id}/actions?offset=${offset}`, { cache: "no-store" });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? "Steps could not be loaded.");
      setActions(previous => offset ? [...new Map([...(previous ?? []), ...data.actions].map((item: BrowserAction) => [item.id, item])).values()] : data.actions);
      setTotal(data.total); setNextOffset(data.nextOffset); setHasMore(data.hasMore);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Steps could not be loaded."); }
    finally { setPending(false); pendingRef.current = false; }
  }
  return <details className="browser-action-history" onToggle={event => { if (event.currentTarget.open && actions === null) void load(0); }}>
    <summary><ChevronDown aria-hidden="true" size={15} />{total !== undefined ? `${total} recorded step${total === 1 ? "" : "s"}` : recentActionLabel(shown.length)}<span>View activity</span></summary>
    <BrowserScreenshotDialog onClose={() => setOpenShot(null)} shot={openShot} />
    <div className="browser-history-content">
      <div className="browser-history-heading"><p>{actions ? `Loaded ${shown.length} of ${total} steps · newest first · refresh for new steps` : `${recentActionLabel(shown.length)} · loading full history`}</p><button className="text-button" disabled={pending} type="button" onClick={() => void load(0)}>Refresh steps</button></div>
      {error ? <p role="alert">{error} <button className="text-button" type="button" disabled={pending} onClick={() => void load(nextOffset)}>Try again</button></p> : null}
      {pending ? <p role="status">Loading steps…</p> : null}
      {!shown.length && !pending && !error ? <p>No steps recorded yet. Browser activity will appear here.</p> : null}
      <ol className="browser-step-list">{shown.map(item => <li key={item.id}>
        <div><strong>{item.action.replaceAll("_", " ")}</strong><Pill tone={item.status === "failed" || item.status === "denied" ? "attention" : item.status === "succeeded" ? "positive" : "neutral"}>{item.status}</Pill><time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString()}</time></div>
        {item.errorMessage ? <p>{item.errorMessage}</p> : null}
        {typeof item.result.title === "string" ? <p>{item.result.title}</p> : null}
        {typeof item.result.url === "string" ? <p className="browser-step-url">{item.result.url}</p> : null}
        {typeof item.result.text === "string" && item.result.text ? <details><summary>View extracted text</summary><pre>{item.result.text}</pre></details> : null}
        {typeof item.result.screenshot_base64 === "string" && item.result.screenshot_base64 ? <details><summary>View screenshot</summary>{
          // Inline screenshots cannot use the image optimizer.
          <button type="button" className="browser-action-thumb-button" aria-label={`View ${item.action} screenshot full size`} onClick={() => setOpenShot({base64: item.result.screenshot_base64 as string, format: typeof item.result.format === "string" ? item.result.format : "jpeg", action: item.action, createdAt: item.createdAt, pageUrl: typeof item.result.url === "string" ? item.result.url : undefined, bytes: typeof item.result.bytes === "number" ? item.result.bytes : undefined})}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img alt={`Screenshot after ${item.action}`} width={960} height={600} loading="lazy" className="browser-history-image" src={`data:${item.result.format === "png" ? "image/png" : "image/jpeg"};base64,${item.result.screenshot_base64}`} />
          </button>}
        </details> : null}
      </li>)}</ol>
      {hasMore ? <button className="soft-button" type="button" disabled={pending} onClick={() => void load(nextOffset)}>{pending ? "Loading…" : "Load earlier steps"}</button> : null}
    </div>
  </details>;
}
