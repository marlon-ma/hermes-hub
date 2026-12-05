"use client";

import { Brain, ChevronDown, ExternalLink, LoaderCircle, RefreshCw, Search } from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";

import {
  parseCompanyBrainSearchPayload,
  parseCompanyBrainToolResult,
  type CompanyBrainSearchPayload,
} from "@/lib/hermes/company-brain-chat-results";
import type { CompanyBrainSearchPart } from "@/lib/hermes/chat-ui-parts";
import { Panel } from "@/components/ui";

type SearchState =
  | { status: "loading" }
  | { payload: CompanyBrainSearchPayload; status: "ready" }
  | { message: string; status: "error" };

export function CompanyBrainSearchCard({ part }: { part: CompanyBrainSearchPart }) {
  const [expanded, setExpanded] = useState(true);
  const [retry, setRetry] = useState(0);
  const structuredPayload = useMemo(
    () => parseCompanyBrainToolResult(part.structuredContent),
    [part.structuredContent],
  );
  const [state, setState] = useState<SearchState>(() => {
    const structured = parseCompanyBrainToolResult(part.structuredContent);
    return structured ? { payload: structured, status: "ready" } : { status: "loading" };
  });

  useEffect(() => {
    if (structuredPayload || part.phase === "streaming" || part.phase === "failed") return;

    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(
          `/api/company-brain/knowledge/search?q=${encodeURIComponent(part.query)}`,
          { cache: "no-store", signal: controller.signal },
        );
        const body: unknown = await response.json().catch(() => null);
        if (!response.ok) {
          const message = body && typeof body === "object" && "error" in body && typeof body.error === "string"
            ? body.error.slice(0, 200)
            : "Approved knowledge could not be loaded.";
          setState({ message, status: "error" });
          return;
        }
        setState({ payload: parseCompanyBrainSearchPayload(body), status: "ready" });
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setState({ message: "Approved knowledge could not be loaded.", status: "error" });
      }
    })();
    return () => controller.abort();
  }, [part.phase, part.query, retry, structuredPayload]);

  const displayState: SearchState = structuredPayload
    ? { payload: structuredPayload, status: "ready" }
    : state;
  const busy = part.phase === "streaming" || displayState.status === "loading";
  const resultCount = displayState.status === "ready" ? displayState.payload.items.length : null;

  return (
    <Panel as="section" className="chat-ui-surface company-brain-chat-card" data-phase={part.phase} pad="none">
      <button
        aria-expanded={expanded}
        className="chat-ui-surface-header ui-band"
        onClick={() => setExpanded((current) => !current)}
        type="button"
      >
        <span className="chat-ui-surface-icon"><Brain aria-hidden="true" size={17} /></span>
        <span className="chat-ui-surface-heading">
          <strong>{part.phase === "streaming" ? "Searching Company Brain" : "Company Brain sources"}</strong>
          <small>
            {part.phase === "failed"
              ? "Search tool failed"
              : resultCount === null
                ? "Looking for approved knowledge"
                : `${resultCount} approved ${resultCount === 1 ? "source" : "sources"}`}
          </small>
        </span>
        {busy && part.phase !== "failed" ? <LoaderCircle aria-hidden="true" className="spin" size={15} /> : null}
        <ChevronDown aria-hidden="true" className="chat-ui-surface-chevron" data-open={expanded} size={16} />
      </button>

      {expanded ? (
        <div aria-live="polite" className="chat-ui-surface-body">
          <div className="company-brain-chat-query">
            <Search aria-hidden="true" size={13} />
            <span>{part.query}</span>
          </div>

          {part.phase === "failed" ? (
            <p className="company-brain-chat-notice" data-tone="error">
              Hermes could not complete this Company Brain search. The reply may still use other sources.
            </p>
          ) : displayState.status === "loading" ? (
            <div aria-label="Loading approved knowledge" className="company-brain-chat-skeletons">
              <span /><span /><span />
            </div>
          ) : displayState.status === "error" ? (
            <div className="company-brain-chat-notice" data-tone="error">
              <span>{displayState.message}</span>
              <button onClick={() => { setState({ status: "loading" }); setRetry((value) => value + 1); }} type="button">
                <RefreshCw aria-hidden="true" size={12} /> Retry
              </button>
            </div>
          ) : displayState.payload.items.length === 0 ? (
            <p className="company-brain-chat-notice">
              {displayState.payload.message || "No approved knowledge matches. Hermes can continue researching live."}
            </p>
          ) : (
            <ol className="company-brain-chat-results">
              {displayState.payload.items.map((hit) => {
                const href = hit.href ?? `/knowledge/${encodeURIComponent(hit.id)}`;
                const external = /^https?:\/\//.test(href);
                return (
                  <li key={hit.id}>
                    <Link href={href} rel={external ? "noreferrer" : undefined} target={external ? "_blank" : undefined}>
                      <span className="company-brain-chat-result-topline">
                        <span className="chip">{hit.kind}</span>
                        <span>v{hit.releaseVersion} · approved {hit.approvedAt.slice(0, 10)}</span>
                      </span>
                      <strong>{hit.title}</strong>
                      <span className="company-brain-chat-snippet">{hit.snippet}</span>
                      <ExternalLink aria-hidden="true" className="company-brain-chat-open" size={13} />
                    </Link>
                  </li>
                );
              })}
            </ol>
          )}

          <Link className="company-brain-chat-library" href="/knowledge">
            Browse approved knowledge <ExternalLink aria-hidden="true" size={12} />
          </Link>
        </div>
      ) : null}
    </Panel>
  );
}
