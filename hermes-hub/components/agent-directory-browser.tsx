"use client";

import { LayoutGrid, List, Search, X } from "lucide-react";
import { type CSSProperties, type ReactNode, useRef, useState } from "react";
import { EmptyState, SearchField, SelectField, Toolbar } from "@/components/ui";
import { agentRequiresReview, selectDirectoryEntries, type DirectoryEntry, type DirectoryFilter, type DirectorySort } from "@/lib/agent-directory-view";
import styles from "./agents-directory.module.css";

export function AgentDirectoryBrowser({ entries, emptyState }: { entries: (DirectoryEntry & { card: ReactNode })[]; emptyState?: ReactNode }) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<DirectoryFilter>("all");
  const [sort, setSort] = useState<DirectorySort>("default");
  const [view, setView] = useState<"list" | "grid">("list");
  const searchRef = useRef<HTMLInputElement>(null);
  const visible = selectDirectoryEntries(entries, query, filter, sort);
  const working = entries.filter((entry) => entry.status === "working").length;
  const attention = entries.filter(agentRequiresReview).length;
  const filtered = Boolean(query.trim()) || filter !== "all";
  const clearFilters = () => { setQuery(""); setFilter("all"); searchRef.current?.focus(); };

  if (entries.length === 0 && emptyState) return emptyState;

  const noMatchTitle = filter === "attention" && !query.trim()
    ? "Nothing needs your review"
    : filter === "working" && !query.trim()
      ? "No agents are working right now"
      : "No agents match this view";
  const noMatchCopy = filter === "attention" && !query.trim()
    ? "Open an agent to see its latest work, or start a new conversation."
    : query.trim()
      ? `No results for “${query.trim()}”. Try a shorter name or a different status.`
      : "Open any agent to give it a task or check its latest result.";

  return <div className={styles.directory}>
    <Toolbar className={styles.toolbar}>
      <SearchField
        ref={searchRef}
        aria-label="Find an agent"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder="Search name, purpose or owner"
        trailing={query ? <button className={styles.searchClear} type="button" aria-label="Clear agent search" onClick={() => { setQuery(""); searchRef.current?.focus(); }}><X size={15} /></button> : null}
      />
      <SelectField className={styles.sort} aria-label="Sort agents" value={sort} onChange={(event) => setSort(event.target.value as DirectorySort)}>
        <option value="default">Default order</option><option value="name">Name A–Z</option><option value="working">Working first</option><option value="attention">To review first</option>
      </SelectField>
      <div className={`workspace-filters ${styles.layout}`} role="group" aria-label="Directory layout">
        <button type="button" aria-label="List view" title="List view" aria-pressed={view === "list"} onClick={() => setView("list")}><List size={17} /></button>
        <button type="button" aria-label="Card view" title="Card view" aria-pressed={view === "grid"} onClick={() => setView("grid")}><LayoutGrid size={16} /></button>
      </div>
    </Toolbar>
    <div className={styles.filterRow}>
      <div className={`workspace-filters ${styles.statusFilters}`} role="group" aria-label="Agent status">
        {([ ["all", "All statuses", null], ["working", "Working", working], ["attention", "To review", attention] ] as const).map(([value, label, count]) => <button type="button" aria-pressed={filter === value} onClick={() => setFilter(value)} key={value}>{label}{count !== null ? <small>{count}</small> : null}</button>)}
      </div>
      {filtered ? <div className={styles.filterResult}><span role="status">{visible.length} of {entries.length} agents</span><button type="button" onClick={clearFilters}>Clear filters</button></div> : null}
    </div>
    {visible.length ? <div className={styles.results} data-view={view}>
      {view === "list" ? <div className={styles.columnLabels} aria-hidden="true"><span>Agent</span><span>Purpose & activity</span><span>Status</span><span /></div> : null}
      <div className={styles.cards}>{visible.map((entry, index) => <div className="ui-rise" key={entry.id} style={{ "--i": Math.min(index, 12) } as CSSProperties}>{entry.card}</div>)}</div>
    </div> : (
      <EmptyState
        className={styles.noMatch}
        tone="raised"
        icon={<Search aria-hidden="true" size={20} />}
        titleAs="h2"
        title={noMatchTitle}
        description={noMatchCopy}
        actions={<button className="secondary-button" type="button" onClick={clearFilters}>Show all agents</button>}
      />
    )}
  </div>;
}
