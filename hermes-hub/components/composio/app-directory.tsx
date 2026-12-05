"use client";

import { ChevronRight, CloudOff, LockKeyhole, Search, X } from "lucide-react";
import { useMemo, useState } from "react";
import type { ComposioCatalogToolkit, FetchPhase } from "@/components/composio/workspace";
import { categoryLabel, PermissionBadge, ShimmerTile, ToolkitLogo } from "@/components/composio/permission-badge";
import { EmptyState, Note, SearchField, Tile, TileList, Toolbar } from "@/components/ui";

// Discover tab over the whole ~1,400-toolkit Composio catalog.
//
// The search box is SERVER-backed (the workspace owns the query and refetches);
// only the category chips filter what is already on screen. That split matters:
// this component holds at most a few hundred rows, so filtering the search
// locally silently limited it to whichever slugs sorted earliest — which is how
// searching "linkedin" or "gmail" came back empty even though both exist.

const VISIBLE_CATEGORIES = 11;

function toolkitBadges(toolkit: ComposioCatalogToolkit): React.ReactElement[] {
  const badges: React.ReactElement[] = [];
  if (toolkit.reviewState === "pilot") badges.push(<PermissionBadge key="pilot" kind="pilot" />);
  if (toolkit.reviewState === "coming_soon") badges.push(<PermissionBadge key="soon" kind="coming_soon" />);
  if (toolkit.reviewState === "blocked") {
    badges.push(<PermissionBadge key="blocked" kind="blocked" />);
    return badges; // No capability claims for refusals.
  }
  const summary = toolkit.policySummary;
  if (summary && summary.read > 0) badges.push(<PermissionBadge count={summary.read} key="read" kind="read" />);
  if (summary && summary.draft > 0) badges.push(<PermissionBadge count={summary.draft} key="draft" kind="draft" />);
  if (summary && summary.approval > 0) badges.push(<PermissionBadge count={summary.approval} key="approval" kind="approval" />);
  if (toolkit.capabilities?.triggers) badges.push(<PermissionBadge key="triggers" kind="triggers" />);
  // Only ever false for a NO_AUTH toolkit; undefined means the catalog did not
  // say, in which case claim nothing.
  if (toolkit.capabilities?.requiresConnection === false) {
    badges.push(<PermissionBadge key="no-connection" kind="no_connection" />);
  }
  return badges;
}

export function ComposioAppDirectory({
  degraded,
  onOpenToolkit,
  onRetry,
  onSearch,
  phase,
  search,
  toolkits,
  totalMatching,
}: {
  /** Composio metadata was unreachable — the reviewed registry still serves. */
  degraded: boolean;
  onOpenToolkit: (toolkit: ComposioCatalogToolkit) => void;
  onRetry: () => void;
  /** Raises the query to the workspace, which refetches server-side. */
  onSearch: (value: string) => void;
  /** The live query, owned by the workspace. */
  search: string;
  /** Total server-side matches, which can exceed what is rendered. */
  totalMatching: number;
  phase: FetchPhase;
  toolkits: ComposioCatalogToolkit[];
}) {
  const [category, setCategory] = useState<string | null>(null);
  // The open catalog has 60+ categories; a dozen chips is a filter, sixty is a wall.
  const [allCategories, setAllCategories] = useState(false);

  const categories = useMemo(() => {
    const seen: string[] = [];
    for (const toolkit of toolkits) {
      if (toolkit.category.length > 0 && !seen.includes(toolkit.category)) seen.push(toolkit.category);
    }
    return seen;
  }, [toolkits]);

  const query = search.trim();
  const visibleCategories = allCategories
    ? categories
    : categories.filter((entry, index) => index < VISIBLE_CATEGORIES || entry === category);
  const hiddenCategoryCount = categories.length - visibleCategories.length;
  // Category only. The search term was applied server-side over every toolkit.
  const filtered =
    category === null ? toolkits : toolkits.filter((toolkit) => toolkit.category === category);

  return (
    <div className="connector-directory ui-stack">
      <Toolbar className="connector-directory-toolbar">
        <SearchField
          aria-label="Search apps"
          onChange={(event) => onSearch(event.target.value)}
          placeholder="Search 1,400+ apps"
          value={search}
        />
        {categories.length > 0 ? (
          <div aria-label="App categories" className="workspace-filters" role="group">
            <button
              aria-pressed={category === null}
              data-active={category === null}
              onClick={() => setCategory(null)}
              type="button"
            >
              All
            </button>
            {visibleCategories.map((entry) => (
              <button
                aria-pressed={category === entry}
                data-active={category === entry}
                key={entry}
                onClick={() => setCategory((current) => (current === entry ? null : entry))}
                type="button"
              >
                {categoryLabel(entry)}
              </button>
            ))}
            {categories.length > VISIBLE_CATEGORIES ? (
              // The last chip in the strip, so it wraps with the others instead of
              // sitting alone on a line below them.
              <button
                aria-expanded={allCategories}
                className="connector-category-more"
                onClick={() => setAllCategories((current) => !current)}
                type="button"
              >
                {allCategories ? "Fewer categories" : `+${hiddenCategoryCount} more`}
              </button>
            ) : null}
          </div>
        ) : null}
      </Toolbar>

      {degraded && phase === "ready" ? (
        <Note className="connector-degraded-note" icon={<CloudOff aria-hidden="true" size={15} />} role="status">
          Live app metadata is unreachable right now — showing Hermes&apos; reviewed registry.
        </Note>
      ) : null}

      {phase === "loading" ? (
        <TileList className="connector-toolkit-list" well>
          <ShimmerTile />
          <ShimmerTile />
          <ShimmerTile />
        </TileList>
      ) : null}

      {phase === "error" ? (
        <Note icon={<LockKeyhole aria-hidden="true" size={16} />} tone="attention">
          <strong>The app catalog is unavailable</strong>
          <span className="connector-note-copy">
            Nothing is wrong with your connections.{" "}
            <button className="text-button" onClick={onRetry} type="button">Try again</button>
          </span>
        </Note>
      ) : null}

      {phase === "ready" && filtered.length === 0 ? (
        <EmptyState
          className="connector-directory-empty"
          description={query.length > 0 ? `Nothing is called “${query}” — search covers 1,400+ apps, so try another name.` : undefined}
          icon={<Search aria-hidden="true" size={18} />}
          role="status"
          title={query.length > 0
            ? "No apps match your search."
            : category !== null
              ? "No apps in this category."
              : "No apps are available yet."}
        />
      ) : null}

      {phase === "ready" && filtered.length > 0 ? (
        <TileList className="connector-toolkit-list" well>
          {filtered.map((toolkit, index) => (
            <Tile
              aria-haspopup="dialog"
              className="connector-toolkit-row"
              data-muted={toolkit.reviewState === "blocked" || toolkit.reviewState === "coming_soon" ? "true" : undefined}
              description={categoryLabel(toolkit.category)}
              index={Math.min(index, 14)}
              key={toolkit.slug}
              leading={<span className="connector-logo"><ToolkitLogo slug={toolkit.slug} /></span>}
              leadingTone="bare"
              onClick={() => onOpenToolkit(toolkit)}
              title={<>
                <span className="connector-account-hint" title={toolkit.name}>{toolkit.name}</span>
                <span className="connector-badges">{toolkitBadges(toolkit)}</span>
              </>}
              trailing={<ChevronRight aria-hidden="true" className="connector-chevron" size={16} />}
            />
          ))}
        </TileList>
      ) : null}

      {phase === "ready" && (query.length > 0 || totalMatching > filtered.length) ? (
        <p className="small faint connector-directory-count">
          {/* Say what is on screen versus what matched, so a partial list never
              reads as "this is everything". */}
          {totalMatching > filtered.length
            ? `Showing ${filtered.length} of ${totalMatching} apps — keep typing to narrow it down.`
            : `${filtered.length} ${filtered.length === 1 ? "app" : "apps"} found.`}
          {query.length > 0 ? (
            <>
              {" "}
              <button
                aria-label="Clear search"
                className="text-button"
                onClick={() => onSearch("")}
                type="button"
              >
                <X aria-hidden="true" size={12} /> Clear search
              </button>
            </>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}
