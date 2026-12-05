"use client";

import * as Dialog from "@radix-ui/react-dialog";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowUpRight, Search, X, type LucideIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

export type WorkspaceDestination = {
  href: string;
  label: string;
  group: string;
  description: string;
  icon: LucideIcon;
};

export function WorkspaceNavigationDialog({ destinations, onNavigate }: {
  destinations: WorkspaceDestination[];
  onNavigate: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const resultsRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const shortcutFocus = useRef<HTMLElement | null>(null);
  const router = useRouter();
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const results = destinations.filter((item) => {
    const text = `${item.label} ${item.group} ${item.description}`.toLocaleLowerCase();
    return terms.every((term) => text.includes(term));
  });

  function changeOpen(next: boolean) {
    setOpen(next);
    if (!next) setQuery("");
  }

  useEffect(() => {
    function handleShortcut(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k" && !event.altKey) {
        event.preventDefault();
        if (!document.querySelector(".workspace-search-dialog")) {
          shortcutFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }
        setOpen((current) => !current);
        setQuery("");
      }
    }
    document.addEventListener("keydown", handleShortcut);
    return () => document.removeEventListener("keydown", handleShortcut);
  }, []);

  function navigate() {
    shortcutFocus.current = null;
    changeOpen(false);
    onNavigate();
  }

  return (
    <Dialog.Root open={open} onOpenChange={changeOpen}>
      <Dialog.Trigger asChild>
        <button className="workspace-search-trigger" type="button" aria-label="Search pages" title="Search pages (⌘ K / Ctrl K)">
          <Search aria-hidden="true" size={16} />
          <span>Search pages</span>
          <kbd>⌘ K</kbd>
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="workspace-search-overlay" />
        <Dialog.Content className="workspace-search-dialog" onOpenAutoFocus={(event) => { event.preventDefault(); inputRef.current?.focus(); }} onCloseAutoFocus={(event) => {
          const previous = shortcutFocus.current;
          shortcutFocus.current = null;
          if (previous?.isConnected && previous.getClientRects().length > 0) {
            event.preventDefault();
            previous.focus();
          }
        }}>
          <Dialog.Title className="sr-only">Go to a page</Dialog.Title>
          <Dialog.Description className="sr-only">Search workspace pages. Use the arrow keys to move through results, and Enter to open a page.</Dialog.Description>
          <div className="workspace-search-input">
            <Search aria-hidden="true" size={20} />
            <input
              ref={inputRef}
              aria-label="Search workspace pages"
              placeholder="Where would you like to go?"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  resultsRef.current?.querySelector<HTMLAnchorElement>("a")?.focus();
                } else if (event.key === "Enter" && results[0]) {
                  event.preventDefault();
                  navigate();
                  router.push(results[0].href);
                }
              }}
            />
            <Dialog.Close asChild><button type="button" className="icon-button" aria-label="Close page search"><X size={18} aria-hidden="true" /></button></Dialog.Close>
          </div>
          <div className="workspace-search-results" ref={resultsRef} onKeyDown={(event) => {
            if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
            event.preventDefault();
            const links = Array.from(resultsRef.current?.querySelectorAll<HTMLAnchorElement>("a") ?? []);
            const index = links.indexOf(document.activeElement as HTMLAnchorElement);
            const next = index + (event.key === "ArrowDown" ? 1 : -1);
            if (next < 0) inputRef.current?.focus();
            else links[Math.min(next, links.length - 1)]?.focus();
          }}>
            {results.length === 0 ? <p className="workspace-search-empty" role="status">No pages match “{query}”. Try a page name or topic.</p> : results.map((item, index) => {
              const Icon = item.icon;
              return <div key={item.href}>
                {index === 0 || results[index - 1]?.group !== item.group ? <p className="workspace-search-group">{item.group}</p> : null}
                <Link className="workspace-search-result" href={item.href} onClick={navigate}>
                  <Icon size={19} aria-hidden="true" />
                  <span><strong>{item.label}</strong><small>{item.description}</small></span>
                  <ArrowUpRight size={15} aria-hidden="true" />
                </Link>
              </div>;
            })}
          </div>
          <div className="workspace-search-footer"><span>↑ ↓ to move · Enter to open</span><span>Esc to close</span></div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
