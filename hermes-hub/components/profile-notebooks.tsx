"use client";

import { CircleAlert, LoaderCircle, NotebookText, RotateCcw } from "lucide-react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { ChatMarkdown } from "@/components/chat-markdown";
import { EmptyState, Panel, PanelBand, SearchField, Tile, TileList } from "@/components/ui";
import type { ProfileNotebook } from "@/lib/hermes/profile-notebooks-payload";

function formatUpdated(value: string | null): string {
  if (!value) return "";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return "";
  return parsed.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

const OPEN_FAILED = "Couldn't reach your runtime — try again.";

/**
 * The notebooks an agent keeps: pick one on the left, read it on the right.
 * Content for the selected notebook is fetched on demand so opening the tab
 * never pulls every file out of the container.
 */
export function ProfileNotebooks({
  agentName,
  agentId,
  notebooks,
  initialContent,
  initialName,
  initialOpenError = null,
  failure = null,
}: {
  agentName: string;
  agentId: string;
  notebooks: ProfileNotebook[];
  initialContent: string;
  initialName: string | null;
  initialOpenError?: string | null;
  /** Set when the list itself could not be read: a failure, not an empty shelf. */
  failure?: string | null;
}) {
  const router = useRouter();
  const [selected, setSelected] = useState<string | null>(initialName);
  const [content, setContent] = useState(initialContent);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [openError, setOpenError] = useState<string | null>(initialOpenError);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => { request.current?.abort(); request.current = null; }, []);

  async function open(name: string, force = false) {
    if (name === selected && !force && !openError) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setSelected(name);
    setLoading(true);
    setOpenError(null);
    try {
      const response = await fetch(
        `/api/agents/${encodeURIComponent(agentId)}/notebooks?name=${encodeURIComponent(name)}`,
        { headers: { accept: "application/json" }, signal: controller.signal },
      );
      if (request.current !== controller) return;
      if (!response.ok) {
        setContent("");
        setOpenError(OPEN_FAILED);
        return;
      }
      const data = (await response.json()) as { content?: string };
      if (request.current !== controller) return;
      if (typeof data.content !== "string") throw new Error(OPEN_FAILED);
      setContent(data.content);
    } catch {
      if (request.current !== controller || controller.signal.aborted) return;
      setContent("");
      setOpenError(OPEN_FAILED);
    } finally {
      if (request.current === controller) { request.current = null; setLoading(false); }
    }
  }

  if (failure) {
    return (
      <EmptyState
        className="notebooks-empty"
        tone="raised"
        role="alert"
        icon={<CircleAlert aria-hidden="true" size={20} />}
        titleAs="h2"
        title={failure}
        description={<>{agentName}&apos;s notebooks live in its runtime, which did not answer just now. Nothing is lost.</>}
        actions={<button className="secondary-button" onClick={() => router.refresh()} type="button"><RotateCcw size={14} /> Try again</button>}
      />
    );
  }

  if (notebooks.length === 0) {
    return (
      <EmptyState
        className="notebooks-empty"
        tone="raised"
        icon={<NotebookText aria-hidden="true" size={20} />}
        titleAs="h2"
        title="No notebooks yet"
        description={<>When {agentName} keeps notes — a reading library, a running brief, a summary it updates over time — they appear here.</>}
        actions={<Link className="secondary-button" href={`/agents/${agentId}`}>Ask {agentName} to start a notebook</Link>}
      />
    );
  }

  const matches = notebooks.filter((notebook) => notebook.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));

  return (
    <div className="notebooks-layout ui-split">
      <nav className="notebooks-list ui-split-list" aria-label="Notebooks">
        <SearchField className="ui-raised notebooks-search" aria-label="Find a notebook" value={query} placeholder="Find a notebook…" onChange={(event) => setQuery(event.target.value)} />
        <span className="notebooks-count">{notebooks.length} {notebooks.length === 1 ? "notebook" : "notebooks"}</span>
        <TileList>
          {matches.map((notebook, index) => (
            <Tile
              className="notebooks-item"
              size="sm"
              index={index}
              aria-current={notebook.name === selected ? "true" : undefined}
              data-active={notebook.name === selected || undefined}
              key={notebook.name}
              onClick={() => open(notebook.name)}
              title={<span className="notebooks-item-name">{notebook.name.replace(/\.md$/, "")}</span>}
              description={notebook.updatedAt ? formatUpdated(notebook.updatedAt) : undefined}
            />
          ))}
        </TileList>
        {query && matches.length === 0 ? <p className="small muted notebooks-nomatch">No notebooks match. <button type="button" className="ghost-button" onClick={() => setQuery("")}>Clear search</button></p> : null}
      </nav>
      <Panel pad="none" className="notebooks-reader ui-split-detail" aria-live="polite">
        {selected ? <PanelBand title={selected.replace(/\.md$/, "")} actions={<button className="ghost-button" disabled={loading} onClick={() => void open(selected, true)} type="button"><RotateCcw size={14} /> Refresh notebook</button>} /> : null}
        <div className="notebooks-reader-body">
          {loading ? (
            <p className="small muted" role="status">
              <LoaderCircle aria-hidden="true" className="spin" size={14} /> Opening…
            </p>
          ) : openError && selected ? (
            <div role="alert" className="ui-stack" data-gap="sm">
              <p className="small">{openError}</p>
              <div><button className="secondary-button" onClick={() => void open(selected, true)} type="button">
                <RotateCcw size={14} /> Try again
              </button></div>
            </div>
          ) : content ? (
            <ChatMarkdown content={content} />
          ) : (
            <p className="small muted">{selected ? "This notebook is empty." : "Pick a notebook to read it."}</p>
          )}
        </div>
      </Panel>
    </div>
  );
}
