"use client";

import { useEffect, useId, useState, type ReactNode } from "react";
import { SegmentedTabs } from "@/components/ui";
import styles from "./manage-workspace.module.css";

/**
 * Section tabs for the management pages (Settings, Company Brain). The strip
 * is the shared SegmentedTabs pill control — no underline, no rule across the
 * page — and it keeps `?section=` in the URL in sync so deep links and the
 * back button restore the right panel. Panels stay mounted once visited so
 * unsaved drafts survive switching.
 */
export function ManagementTabs({ sections, label }: {
  sections: { id: string; label: string; count?: number; content: ReactNode }[];
  label: string;
}) {
  const [selected, setSelected] = useState(sections[0]?.id ?? "");
  const [visited, setVisited] = useState(() => new Set([sections[0]?.id]));
  const id = useId();
  const allowed = sections.map((section) => section.id).join("|");
  useEffect(() => {
    function restore() {
      const url = new URL(window.location.href);
      const requested = url.searchParams.get("section") ?? url.hash.slice(1);
      const ids = allowed.split("|").filter(Boolean);
      const next = ids.includes(requested) ? requested : ids[0];
      if (!next) return;
      setSelected(next);
      setVisited((current) => new Set([...current, next]));
    }
    // Read the URL after hydration; server and first client render stay equal.
    const timer = setTimeout(restore, 0);
    window.addEventListener("popstate", restore);
    window.addEventListener("hashchange", restore);
    return () => { clearTimeout(timer); window.removeEventListener("popstate", restore); window.removeEventListener("hashchange", restore); };
  }, [allowed]);
  function select(next: string) {
    setSelected(next);
    setVisited((current) => new Set([...current, next]));
    const url = new URL(window.location.href);
    url.searchParams.set("section", next);
    url.hash = "";
    window.history.replaceState(window.history.state, "", url);
  }
  if (!sections.length) return null;
  return <div className={styles.tabs}>
    <SegmentedTabs
      className={`workspace-tabs ${styles.tabBar}`}
      idBase={id}
      label={label}
      items={sections.map((section) => ({ id: section.id, label: section.label, count: section.count, controls: `${id}-${section.id}-panel` }))}
      onChange={select}
      value={selected}
    />
    <div className={styles.tabPanels}>{sections.map((section) => <div key={section.id} role="tabpanel" id={`${id}-${section.id}-panel`} aria-labelledby={`${id}-${section.id}-tab`} hidden={selected !== section.id}>{visited.has(section.id) ? section.content : null}</div>)}</div>
  </div>;
}
