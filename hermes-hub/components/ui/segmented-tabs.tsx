"use client";

import Link from "next/link";
import { useId, useRef, type KeyboardEvent, type ReactNode } from "react";

export type SegmentedItem = { id: string; label: ReactNode; count?: number | string | null; icon?: ReactNode; href?: string; disabled?: boolean; /** Per-tab aria-controls when each tab owns its own panel (see ManagementTabs). */ controls?: string };

/**
 * Pill tab strip. With `onChange` it is a real tablist (roving focus, arrow
 * keys, aria-selected); with `href` items it is a nav of links. Never
 * underlines, never draws a rule across the page.
 */
export function SegmentedTabs({ items, value, onChange, label, size = "md", stretch, className = "", panelId, idBase }: {
  items: SegmentedItem[];
  value: string;
  onChange?: (id: string) => void;
  label: string;
  size?: "sm" | "md";
  stretch?: boolean;
  className?: string;
  /** When the tabs control a single swapped panel, pass its id for aria-controls. */
  panelId?: string;
  /** Override the generated id prefix so a caller can point tabpanels' aria-labelledby at `${idBase}-${item.id}-tab`. */
  idBase?: string;
}) {
  const generatedId = useId();
  const id = idBase ?? generatedId;
  const refs = useRef(new Map<string, HTMLElement>());
  const asLinks = items.some((item) => item.href);
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!onChange) return;
    const enabled = items.filter((item) => !item.disabled);
    const index = enabled.findIndex((item) => item.id === value);
    const next = event.key === "ArrowRight" ? (index + 1) % enabled.length
      : event.key === "ArrowLeft" ? (index + enabled.length - 1) % enabled.length
      : event.key === "Home" ? 0
      : event.key === "End" ? enabled.length - 1
      : -1;
    if (next < 0) return;
    event.preventDefault();
    onChange(enabled[next].id);
    refs.current.get(enabled[next].id)?.focus();
  }
  const Wrapper = asLinks ? "nav" : "div";
  return (
    <Wrapper
      className={`ui-segmented ${className}`.trim()}
      data-size={size}
      data-stretch={stretch ? "true" : undefined}
      role={asLinks ? undefined : "tablist"}
      aria-label={label}
      aria-orientation={asLinks ? undefined : "horizontal"}
      onKeyDown={asLinks ? undefined : onKeyDown}
    >
      {items.map((item) => {
        const active = item.id === value;
        const inner = <>{item.icon}{item.label}{item.count !== undefined && item.count !== null ? <small data-tab-count="">{item.count}</small> : null}</>;
        if (item.href) {
          return <Link key={item.id} href={item.href} aria-current={active ? "page" : undefined} aria-disabled={item.disabled || undefined} tabIndex={item.disabled ? -1 : undefined}>{inner}</Link>;
        }
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            id={`${id}-${item.id}-tab`}
            aria-selected={active}
            aria-controls={item.controls ?? panelId}
            tabIndex={active ? 0 : -1}
            disabled={item.disabled}
            onClick={() => onChange?.(item.id)}
            ref={(node) => { if (node) refs.current.set(item.id, node); else refs.current.delete(item.id); }}
          >
            {inner}
          </button>
        );
      })}
    </Wrapper>
  );
}
