import type { ComponentPropsWithoutRef, ReactNode } from "react";

export type PillTone = "neutral" | "positive" | "info" | "attention" | "accent" | "ink" | "outline";

/** Tonal pill for status, format, or a small tag. No border. */
export function Pill({ tone = "neutral", dot, size = "md", mono, className = "", children, ...rest }: { tone?: PillTone; dot?: boolean; size?: "md" | "lg"; mono?: boolean; className?: string; children: ReactNode } & Omit<ComponentPropsWithoutRef<"span">, "className" | "children">) {
  return (
    <span className={`ui-pill ${mono ? "ui-pill-mono" : ""} ${className}`.trim()} data-tone={tone === "neutral" ? undefined : tone} data-size={size} {...rest}>
      {dot ? <span aria-hidden="true" className="ui-dot" /> : null}
      {children}
    </span>
  );
}

/** Row of metric tiles. Each tile can be a button (filter) when `onClick` is given, or a link with `href`. */
export function StatTiles({ items, density, className = "" }: {
  items: { label: ReactNode; value: ReactNode; hint?: ReactNode; tone?: "well" | "raised" | "accent" | "positive" | "attention"; onClick?: () => void; pressed?: boolean; href?: string }[];
  /** compact = value and label on one line, for a strip that must stay short above a list. */
  density?: "compact";
  className?: string;
}) {
  return (
    <div className={`ui-stat-tiles ${className}`.trim()} data-density={density}>
      {items.map((item, index) => {
        const body = <><span className="ui-stat-label">{item.label}</span><span className="ui-stat-value">{item.value}</span>{item.hint ? <span className="ui-stat-hint">{item.hint}</span> : null}</>;
        const tone = item.tone === "well" ? undefined : item.tone;
        if (item.href) return <a key={index} href={item.href} className="ui-stat" data-tone={tone}>{body}</a>;
        if (item.onClick) return <button key={index} type="button" className="ui-stat" data-tone={tone} aria-pressed={item.pressed} onClick={item.onClick}>{body}</button>;
        return <div key={index} className="ui-stat" data-tone={tone}>{body}</div>;
      })}
    </div>
  );
}

export function EmptyState({ icon, title, titleAs: TitleTag = "strong", description, actions, tone, className = "", ...rest }: { icon?: ReactNode; title: ReactNode; /** Render the title as a heading when the empty state is the section's only heading (e2e locators look for role=heading). */ titleAs?: "strong" | "h2" | "h3"; description?: ReactNode; actions?: ReactNode; tone?: "well" | "plain" | "raised"; className?: string } & Omit<ComponentPropsWithoutRef<"div">, "className" | "title">) {
  return (
    <div className={`ui-empty ${className}`.trim()} data-tone={tone === "well" ? undefined : tone} {...rest}>
      {icon ? <span className="ui-empty-icon">{icon}</span> : null}
      <TitleTag className="ui-empty-title">{title}</TitleTag>
      {description ? <p className="ui-empty-description">{description}</p> : null}
      {actions ? <div className="ui-empty-actions">{actions}</div> : null}
    </div>
  );
}

/** Key/value rows with zebra tone instead of rules. */
export function KeyValueList({ items, plain, className = "" }: { items: { key: ReactNode; value: ReactNode }[]; plain?: boolean; className?: string }) {
  return (
    <dl className={`ui-kv ${className}`.trim()} data-plain={plain ? "true" : undefined}>
      {items.map((item, index) => <div key={index}><dt>{item.key}</dt><dd>{item.value}</dd></div>)}
    </dl>
  );
}
