"use client";

import { Bot, CheckCircle2, ChevronDown, LoaderCircle, XCircle } from "lucide-react";
import { useState } from "react";
import type { SubagentPart } from "@/lib/hermes/chat-ui-parts";

/** One delegated child under the parent turn: goal, live status, and — once it
 *  settles — the summary the parent received. */
export function SubagentCard({ part }: { part: SubagentPart }) {
  const [open, setOpen] = useState(false);
  const running = part.phase === "streaming";
  const failed = part.phase === "failed";
  const meta: string[] = [];
  if (part.model) meta.push(part.model);
  if (typeof part.toolCount === "number") meta.push(`${part.toolCount} tool call${part.toolCount === 1 ? "" : "s"}`);
  if (typeof part.durationSeconds === "number") meta.push(`${Math.round(part.durationSeconds)}s`);
  if (typeof part.costUsd === "number" && part.costUsd > 0) meta.push(`$${part.costUsd.toFixed(3)}`);
  const detail = part.summary || part.outputTail;
  return (
    <section className="subagent-card" data-phase={part.phase} aria-live="polite">
      <header className="subagent-card-head">
        <Bot aria-hidden="true" size={15} />
        <span className="subagent-card-goal">{part.goal || "Delegated task"}</span>
        <span className="subagent-card-status">
          {running
            ? <><LoaderCircle aria-hidden="true" className="spin" size={13} /> working</>
            : failed
              ? <><XCircle aria-hidden="true" size={13} /> {part.status}</>
              : <><CheckCircle2 aria-hidden="true" size={13} /> {part.status}</>}
        </span>
      </header>
      {meta.length > 0 ? <p className="subagent-card-meta">{meta.join(" · ")}</p> : null}
      {detail ? (
        <div className="subagent-card-detail">
          <button
            aria-expanded={open}
            className="subagent-card-toggle"
            onClick={() => setOpen((value) => !value)}
            type="button"
          >
            <ChevronDown aria-hidden="true" size={13} style={{ transform: open ? "rotate(180deg)" : undefined }} />
            {open ? "Hide what it found" : "What it found"}
          </button>
          {open ? <pre className="subagent-card-summary">{detail}</pre> : null}
        </div>
      ) : null}
    </section>
  );
}
