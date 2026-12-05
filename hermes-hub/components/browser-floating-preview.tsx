"use client";

import { ExternalLink, Globe2, Maximize2, Minimize2, Minus, Move, RefreshCw, RotateCcw, X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { BROWSER_WINDOW_STORAGE, clampBrowserWindow, defaultBrowserWindow, readBrowserWindow, resizeBrowserWindow, type BrowserWindowCorner, type BrowserWindowRect } from "@/lib/browser-window";
import styles from "./browser-floating-preview.module.css";

const subscribe = () => () => {};
function viewport() { return { width: window.innerWidth, height: window.visualViewport?.height ?? window.innerHeight }; }
function initialRect() {
  if (typeof window === "undefined") return { x: 20, y: 20, width: 680, height: 500 };
  try { return readBrowserWindow(localStorage.getItem(BROWSER_WINDOW_STORAGE), viewport()); }
  catch { return defaultBrowserWindow(viewport()); }
}
const corners = { nw: "northwest", ne: "northeast", sw: "southwest", se: "southeast" } as const;

export function BrowserFloatingPreview({ title, domain, src, status, controls, message, onClose }: {
  title: string; domain: string; src: string; status: string; controls: ReactNode; message?: ReactNode; onClose: () => void;
}) {
  const ready = useSyncExternalStore(subscribe, () => true, () => false);
  const [rect, setRect] = useState<BrowserWindowRect>(initialRect);
  const [size, setSize] = useState(() => typeof window === "undefined" ? { width: 1280, height: 800 } : viewport());
  const [mode, setMode] = useState<"floating" | "minimized" | "expanded">("floating");
  const previousMode = useRef<"floating" | "expanded">("floating");
  const [generation, setGeneration] = useState(0);
  const [loading, setLoading] = useState(true);
  const [slow, setSlow] = useState(false);
  const [dragging, setDragging] = useState(false);
  const gesture = useRef<{ x: number; y: number; rect: BrowserWindowRect; corner?: BrowserWindowCorner; pointer: number } | null>(null);

  useEffect(() => {
    const resize = () => { const next = viewport(); setSize(next); setRect(current => clampBrowserWindow(current, next)); };
    window.addEventListener("resize", resize);
    window.visualViewport?.addEventListener("resize", resize);
    return () => { window.removeEventListener("resize", resize); window.visualViewport?.removeEventListener("resize", resize); };
  }, []);
  useEffect(() => {
    const timer = setTimeout(() => { try { localStorage.setItem(BROWSER_WINDOW_STORAGE, JSON.stringify(rect)); } catch { /* Private mode is supported. */ } }, 200);
    return () => clearTimeout(timer);
  }, [rect]);
  useEffect(() => {
    if (!loading) return;
    const timer = setTimeout(() => setSlow(true), 12000);
    return () => clearTimeout(timer);
  }, [loading, generation]);

  function handlePointerDown(event: PointerEvent<HTMLButtonElement>) {
    if (event.button !== 0 || mode !== "floating") return;
    const corner = event.currentTarget.dataset.resizeCorner as BrowserWindowCorner | undefined;
    gesture.current = { x: event.clientX, y: event.clientY, rect, corner, pointer: event.pointerId };
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
  }
  function handlePointerMove(event: PointerEvent<HTMLButtonElement>) {
    const start = gesture.current;
    if (!start || event.pointerId !== start.pointer) return;
    const dx = event.clientX - start.x, dy = event.clientY - start.y;
    setRect(start.corner ? resizeBrowserWindow(start.rect, start.corner, dx, dy, viewport()) : clampBrowserWindow({ ...start.rect, x: start.rect.x + dx, y: start.rect.y + dy }, viewport()));
  }
  function handlePointerEnd() { gesture.current = null; setDragging(false); }
  function keyboard(event: KeyboardEvent<HTMLButtonElement>, corner?: BrowserWindowCorner) {
    if (mode !== "floating") return;
    const step = event.shiftKey ? 40 : 10;
    const dx = event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0;
    const dy = event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0;
    if (event.key === "Home") { event.preventDefault(); setRect(defaultBrowserWindow(viewport())); }
    if (!dx && !dy) return;
    event.preventDefault();
    setRect(current => corner ? resizeBrowserWindow(current, corner, dx, dy, viewport()) : clampBrowserWindow({ ...current, x: current.x + dx, y: current.y + dy }, viewport()));
  }
  function minimize() { previousMode.current = mode === "expanded" ? "expanded" : "floating"; setMode("minimized"); }
  function toggleExpanded() { setMode(current => current === "expanded" ? "floating" : "expanded"); }
  const minimized = mode === "minimized";
  const expanded = mode === "expanded";
  const width = minimized ? Math.min(320, size.width - 16) : expanded ? size.width - 16 : rect.width;
  const height = minimized ? 56 : expanded ? size.height - 16 : rect.height;
  const x = expanded ? 8 : Math.max(8, Math.min(rect.x, size.width - width - 8));
  const y = expanded ? 8 : Math.max(8, Math.min(rect.y, size.height - height - 8));
  if (!ready) return null;
  return createPortal(<section role="region" aria-label="Browser preview window" className={`${styles.window} ${dragging ? styles.dragging : ""}`} data-mode={mode}
    style={{ left: x, top: y, width, height }} onKeyDown={event => { if (event.key === "Escape" && !minimized) { event.stopPropagation(); minimize(); } }}>
    <header className={styles.header}>
      {minimized ? <button type="button" className={styles.restore} aria-label="Restore preview" onClick={() => setMode(previousMode.current)}><Globe2 size={18} aria-hidden="true" /><span><strong>{domain}</strong><small>{status} · Restore preview</small></span></button>
        : <button type="button" className={styles.dragHandle} aria-label="Move browser window" title="Drag to move · Arrow keys to move · Double-click to expand" onPointerDown={handlePointerDown} onPointerMove={handlePointerMove} onPointerUp={handlePointerEnd} onPointerCancel={handlePointerEnd} onLostPointerCapture={handlePointerEnd} onKeyDown={event => keyboard(event)} onDoubleClick={toggleExpanded}><Globe2 size={18} aria-hidden="true" /><span><strong>{domain}</strong><small>{status}</small></span><Move className={styles.moveIcon} size={14} aria-hidden="true" /></button>}
      {!minimized ? <><button type="button" aria-label="Minimize preview" title="Minimize — keep browser running" onClick={minimize}><Minus size={17} /></button><button type="button" aria-label={expanded ? "Restore window size" : "Expand preview"} title={expanded ? "Restore window size" : "Expand preview"} onClick={toggleExpanded}>{expanded ? <Minimize2 size={17} /> : <Maximize2 size={17} />}</button></> : null}
      <button type="button" aria-label="Close preview" title="Close preview — keep browser running" onClick={onClose}><X size={18} /></button>
    </header>
    <div className={styles.content} hidden={minimized}>
      <div className={styles.toolbar}><span className={styles.title} title={title}>{title}</span><div className={styles.tools}>
        <button type="button" aria-label="Reset preview size and position" title="Reset size and position" onClick={() => { setMode("floating"); setRect(defaultBrowserWindow(viewport())); }}><RotateCcw size={16} /></button>
        <button type="button" aria-label="Reconnect preview" title="Reconnect preview" onClick={() => { setLoading(true); setSlow(false); setGeneration(g => g + 1); }}><RefreshCw size={16} /></button>
        <a href={src} target="_blank" rel="noreferrer" aria-label="Open preview in new tab" title="Open in new tab"><ExternalLink size={16} /></a>
      </div></div>
      <div className={styles.frame}>
        {loading ? <div role="status" className={styles.loading}>{slow ? "Preview is taking longer than expected. Try reconnecting." : "Connecting to your browser…"}</div> : null}
        <iframe key={generation} src={src} title={`Browser preview: ${title}`} onLoad={() => { setLoading(false); setSlow(false); }} onError={() => { setLoading(true); setSlow(true); }} />
      </div>
      {message ? <div className={styles.message}>{message}</div> : null}
      <footer className={styles.footer}><span className={styles.status}><i aria-hidden="true" />{status}</span><div>{controls}</div></footer>
    </div>
    {mode === "floating" ? (Object.keys(corners) as BrowserWindowCorner[]).map(corner => <button key={corner} type="button" className={`${styles.resize} ${styles[corner]}`} aria-label={`Resize browser window ${corners[corner]}`} title="Drag to resize · Arrow keys to resize" data-resize-corner={corner} onPointerDown={handlePointerDown} onPointerMove={handlePointerMove} onPointerUp={handlePointerEnd} onPointerCancel={handlePointerEnd} onLostPointerCapture={handlePointerEnd} onKeyDown={event => keyboard(event, corner)} />) : null}
  </section>, document.body);
}
