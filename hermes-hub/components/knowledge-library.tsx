"use client";

import {
  ArrowUpRight, LayoutGrid, List, BookOpenCheck,
  LoaderCircle,
  MessageCircleQuestion,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import styles from "./manage-workspace.module.css";
import { filterKnowledgeCards } from "@/lib/hermes/manage-views";
import { KnowledgeKindIcon } from "@/components/knowledge-kind-icon";
import { EmptyState, Note, Pill, SearchField, Tile, TileList, Toolbar } from "@/components/ui";

export type KnowledgeItemCard = {
  id: string;
  kind: string;
  title: string;
  excerpt: string;
  releaseVersion: number;
  approvedAt: string | null;
  reviewDue: boolean;
};

const KIND_FILTERS = [
  { value: "", label: "All" },
  { value: "instruction", label: "Instructions" },
  { value: "knowledge", label: "Knowledge" },
  { value: "workflow", label: "Workflows" },
  { value: "example", label: "Examples" },
] as const;

function relativeDate(iso: string | null): string {
  if (!iso) return "recently";
  const diffDays = Math.round((Date.now() - new Date(iso).getTime()) / 86_400_000);
  if (diffDays < 1) return "today";
  if (diffDays === 1) return "yesterday";
  if (diffDays < 30) return `${diffDays}d ago`;
  const diffMonths = Math.round(diffDays / 30);
  return diffMonths <= 1 ? "a month ago" : `${diffMonths} months ago`;
}

type SearchHit = {
  id: string;
  kind: string;
  title: string;
  snippet: string;
  releaseVersion: number;
  approvedAt: string | null;
};

/** Member-facing browse + search over the ACTIVE release. The item list comes
 *  from the server component (RLS already scopes it); the search box uses the
 *  Retrieval v1 route. */
export function KnowledgeLibrary({ items }: { items: KnowledgeItemCard[] }) {
  const [query, setQuery] = useState("");
  const [view, setView] = useState<"list" | "grid">("list");
  const [reviewDue, setReviewDue] = useState(false);
  const [resolvedQuery, setResolvedQuery] = useState("");
  const [kind, setKind] = useState("");
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const debounce = useRef<number | null>(null);
  // Request-sequence guard: a slow earlier response must not overwrite the
  // grid with results for a query the input no longer shows. The
  // AbortController cancels the actual in-flight fetch (cleanup + a query
  // change both call it); the sequence number is the belt-and-suspenders
  // check for the rare case a response still lands after being superseded.
  const requestIdRef = useRef(0);

  useEffect(() => {
    if (debounce.current) window.clearTimeout(debounce.current);
    const trimmed = query.trim();
    const requestId = ++requestIdRef.current;
    const controller = new AbortController();
    // All state updates happen inside the debounce timer (never synchronously
    // in the effect body); a sub-2-character query just resets to browse mode.
    debounce.current = window.setTimeout(async () => {
      if (trimmed.length < 2) {
        setHits(null);
        setSearchError(null);
        setSearching(false);
        return;
      }
      setSearching(true);
      setSearchError(null);
      try {
        const response = await fetch(
          `/api/company-brain/knowledge/search?q=${encodeURIComponent(trimmed)}`,
          { signal: controller.signal },
        );
        const payload = (await response.json().catch(() => null)) as
          | { items?: SearchHit[]; error?: string }
          | null;
        if (requestIdRef.current !== requestId) return; // superseded by a newer query
        if (!response.ok || !Array.isArray(payload?.items)) {
          setSearchError(payload?.error ?? "Knowledge search is unavailable. Try again.");
          setHits(null);
          return;
        }
        setHits(payload.items);
        setResolvedQuery(trimmed);
      } catch {
        if (controller.signal.aborted) return; // cleanup/unmount, not a real failure
        if (requestIdRef.current !== requestId) return;
        setSearchError("Could not reach knowledge search. Check your connection and try again.");
        setHits(null);
      } finally {
        if (requestIdRef.current === requestId) setSearching(false);
      }
    }, 300);
    return () => {
      if (debounce.current) window.clearTimeout(debounce.current);
      controller.abort();
    };
  }, [query, retry]);

  const reviewDueById = new Map(items.map((item) => [item.id, item.reviewDue]));
  const cards: KnowledgeItemCard[] =
    hits === null || resolvedQuery !== query.trim()
      ? items.filter((item) => query.trim().length < 2 || `${item.title} ${item.excerpt}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
      : hits.map((hit) => ({
          id: hit.id,
          kind: hit.kind,
          title: hit.title,
          excerpt: hit.snippet.replace(/<[^>]+>/g, ""),
          releaseVersion: hit.releaseVersion,
          approvedAt: hit.approvedAt,
          reviewDue: reviewDueById.get(hit.id) ?? false,
        }));
  const visible = filterKnowledgeCards(cards, kind, reviewDue);
  const excerpt = (card: KnowledgeItemCard) => (card.excerpt.length > 165 ? `${card.excerpt.slice(0, 164)}…` : card.excerpt);
  const approval = (card: KnowledgeItemCard) => (card.reviewDue
    ? <Pill tone="attention" dot>Review due</Pill>
    : <span>Approved {relativeDate(card.approvedAt)}</span>);

  return (
    <div className={styles.stack}>
      <div className={styles.toolbarStack}>
        <Toolbar>
          <SearchField
            aria-label="Search approved knowledge"
            className={styles.search}
            maxLength={200}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Find an answer, process, or policy…"
            trailing={searching ? <LoaderCircle aria-hidden="true" className="spin faint" size={15} /> : undefined}
            value={query}
          />
          <span className="ui-toolbar-spacer" />
          <label className={styles.checkboxFilter}><input type="checkbox" checked={reviewDue} onChange={(event) => setReviewDue(event.target.checked)} /> Review due only</label>
          <div className="ui-segmented" data-size="sm" role="group" aria-label="Knowledge layout">
            <button type="button" aria-pressed={view === "list"} aria-label="List view" onClick={() => setView("list")}><List size={15} /></button>
            <button type="button" aria-pressed={view === "grid"} aria-label="Grid view" onClick={() => setView("grid")}><LayoutGrid size={15} /></button>
          </div>
        </Toolbar>
        <Toolbar>
          <div className={styles.filters} role="group" aria-label="Knowledge categories">{KIND_FILTERS.map((filter) => <button aria-pressed={kind === filter.value} key={filter.value} onClick={() => setKind(filter.value)} type="button">{filter.label}<em>{filter.value ? items.filter((item) => item.kind === filter.value).length : items.length}</em></button>)}</div>
          <span className="ui-toolbar-spacer" />
          <p className={styles.resultCount} role="status">{visible.length} {visible.length === 1 ? "item" : "items"}{query.trim().length > 1 ? ` matching “${query.trim()}”` : ""}{searching ? " · searching contents…" : ""}</p>
        </Toolbar>
      </div>
      {searchError ? (
        <Note tone="attention" role="alert" action={<button className="ui-note-action" type="button" onClick={() => setRetry((value) => value + 1)}>Retry full search</button>}>
          {searchError} Showing matching titles below.
        </Note>
      ) : null}
      {visible.length === 0 && !searching ? (
        <EmptyState
          icon={<BookOpenCheck size={20} />}
          title="No matching knowledge"
          description="Try another phrase or broaden your filters. You can also ask Saad to research something new."
          actions={<><button className="secondary-button" type="button" onClick={() => { setQuery(""); setKind(""); setReviewDue(false); }}>Clear filters</button><Link className="ghost-button" href="/home?workspace=company"><MessageCircleQuestion size={15} /> Ask Stack</Link></>}
        />
      ) : view === "list" ? (
        <TileList well className={styles.knowledgeList}>
          {visible.map((card, index) => (
            <Tile
              key={card.id}
              href={`/knowledge/${card.id}`}
              index={index}
              align="start"
              leading={<KnowledgeKindIcon kind={card.kind} size={18} />}
              leadingTone="accent"
              title={card.title}
              description={excerpt(card)}
              clamp={2}
              meta={<><span style={{ textTransform: "capitalize" }}>{card.kind}</span><span>Brain v{card.releaseVersion}</span></>}
              trailing={<>{approval(card)}<ArrowUpRight size={15} aria-hidden="true" /></>}
            />
          ))}
        </TileList>
      ) : (
        <div className={styles.knowledgeGrid}>
          {visible.map((card, index) => (
            <Link className={`${styles.knowledgeCard} ui-rise`} href={`/knowledge/${card.id}`} key={card.id} style={{ "--i": index } as CSSProperties}>
              <div className={styles.kind}><span className={styles.kindMark}><KnowledgeKindIcon kind={card.kind} size={15} /></span><span>{card.kind}</span></div>
              <div><h3>{card.title}</h3><p>{excerpt(card)}</p></div>
              <div className={styles.cardMeta}><span>{approval(card)}</span><span className={styles.kind}>Brain v{card.releaseVersion} <ArrowUpRight size={14} aria-hidden="true" /></span></div>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
