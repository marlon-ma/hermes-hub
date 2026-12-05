import { ChevronDown } from "lucide-react";
import type { ComponentPropsWithoutRef, ReactNode } from "react";

/** Title row for a page section: title, count, hint, actions on the right. */
export function SectionHeader({ title, count, hint, actions, eyebrow, size = "md", as: Tag = "h2", className = "", ...rest }: {
  title: ReactNode;
  count?: number | string | null;
  hint?: ReactNode;
  actions?: ReactNode;
  eyebrow?: ReactNode;
  size?: "md" | "lg";
  as?: "h2" | "h3";
  className?: string;
} & Omit<ComponentPropsWithoutRef<"div">, "className" | "title">) {
  return (
    <div className={`ui-section-head ${className}`.trim()} data-size={size} {...rest}>
      <div className="ui-stack" data-gap="sm" style={{ gap: 2 }}>
        {eyebrow ? <span className="ui-eyebrow">{eyebrow}</span> : null}
        <Tag className="ui-section-title">{title}</Tag>
      </div>
      {count !== undefined && count !== null ? <span className="ui-section-count">{count}</span> : null}
      {hint ? <span className="ui-section-hint">{hint}</span> : null}
      {actions ? <div className="ui-section-actions">{actions}</div> : null}
    </div>
  );
}

/** Collapsible variant: the title is a button that toggles `expanded`. */
export function CollapsibleSectionHeader({ title, count, hint, actions, expanded, onToggle, controls, as: Tag = "h2", className = "" }: {
  title: ReactNode;
  count?: number | string | null;
  hint?: ReactNode;
  actions?: ReactNode;
  expanded: boolean;
  onToggle: () => void;
  controls?: string;
  as?: "h2" | "h3";
  className?: string;
}) {
  return (
    <div className={`ui-section-head ${className}`.trim()}>
      <Tag className="ui-section-title" style={{ display: "contents" }}>
        <button type="button" className="ui-section-toggle" aria-expanded={expanded} aria-controls={controls} onClick={onToggle}>
          <ChevronDown aria-hidden="true" />
          <span className="ui-section-title">{title}</span>
        </button>
      </Tag>
      {count !== undefined && count !== null ? <span className="ui-section-count">{count}</span> : null}
      {hint ? <span className="ui-section-hint">{hint}</span> : null}
      {actions ? <div className="ui-section-actions">{actions}</div> : null}
    </div>
  );
}
