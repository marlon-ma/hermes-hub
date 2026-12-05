"use client";

import { Download, MoreHorizontal, Share2, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import styles from "./workspace-experience.module.css";

export function ConversationActions({ title, running, onExport, onShare, onDelete }: { title: string; running: boolean; onExport: () => void; onShare: () => void; onDelete: () => void }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => {
      // A modal opened above this disclosure owns its own dismissal first.
      if (event.key !== "Escape" || document.querySelector('[role="dialog"]')) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape, true);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape, true); };
  }, [open]);
  const action = (run: () => void) => { setOpen(false); run(); };
  return <div className={styles.conversationActions} ref={root}>
    <button className="icon-button" type="button" aria-label={`Actions for ${title}`} aria-expanded={open} onClick={() => setOpen((value) => !value)} ref={trigger}><MoreHorizontal size={17} /></button>
    {open ? <div className={styles.conversationMenu} aria-label={`Actions for ${title}`}>
      <button type="button" onClick={() => action(onShare)}><Share2 size={14} /> Share conversation</button>
      <button type="button" onClick={() => action(onExport)}><Download size={14} /> Export Markdown</button>
      <button type="button" disabled={running} onClick={() => action(onDelete)} title={running ? "Available when the reply finishes" : undefined}><Trash2 size={14} /> Delete conversation</button>
      {running ? <small>The reply is still running.</small> : null}
    </div> : null}
  </div>;
}
