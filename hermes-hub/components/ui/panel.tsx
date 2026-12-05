import type { ComponentPropsWithoutRef, ElementType, ReactNode } from "react";

type PanelProps<T extends ElementType> = {
  as?: T;
  /** raised = white card on the canvas (default); soft = recessed well; ghost = layout only; accent = tinted callout. */
  tone?: "raised" | "soft" | "ghost" | "accent";
  pad?: "none" | "sm" | "md" | "lg";
  interactive?: boolean;
  className?: string;
  children?: ReactNode;
} & Omit<ComponentPropsWithoutRef<T>, "as" | "className" | "children">;

/** A surface that separates from its neighbours by tone and shadow, never by a border. */
export function Panel<T extends ElementType = "section">({ as, tone = "raised", pad = "md", interactive, className = "", children, ...rest }: PanelProps<T>) {
  const Tag = (as ?? "section") as ElementType;
  return (
    <Tag className={`ui-panel ${className}`.trim()} data-tone={tone} data-pad={pad} data-interactive={interactive ? "true" : undefined} {...rest}>
      {children}
    </Tag>
  );
}

/** Recessed group: a tinted container that tiles or fields sit inside. */
export function Well({ pad = "sm", className = "", children, ...rest }: { pad?: "sm" | "md"; className?: string; children?: ReactNode } & Omit<ComponentPropsWithoutRef<"div">, "className" | "children">) {
  return <div className={`ui-well ${className}`.trim()} data-pad={pad} {...rest}>{children}</div>;
}

/** Tonal header band at the top of a Panel with pad="none" — what a border-bottom header used to be. */
export function PanelBand({ title, titleAs: TitleTag = "strong", hint, actions, className = "" }: { title: ReactNode; /** Render the title as a heading when the band is the panel's only heading. */ titleAs?: "strong" | "h2" | "h3"; hint?: ReactNode; actions?: ReactNode; className?: string }) {
  return (
    <div className={`ui-band ${className}`.trim()}>
      <div className="ui-inline" data-gap="sm"><TitleTag className={TitleTag === "strong" ? undefined : "ui-band-title"}>{title}</TitleTag>{hint ? <span>{hint}</span> : null}</div>
      {actions ? <div className="ui-inline" data-gap="sm">{actions}</div> : null}
    </div>
  );
}

export function Stack({ gap = "md", className = "", children, ...rest }: { gap?: "sm" | "md" | "lg"; className?: string; children?: ReactNode } & Omit<ComponentPropsWithoutRef<"div">, "className" | "children">) {
  return <div className={`ui-stack ${className}`.trim()} data-gap={gap} {...rest}>{children}</div>;
}

export function Inline({ gap = "md", justify, className = "", children, ...rest }: { gap?: "sm" | "md"; justify?: "between" | "end"; className?: string; children?: ReactNode } & Omit<ComponentPropsWithoutRef<"div">, "className" | "children">) {
  return <div className={`ui-inline ${className}`.trim()} data-gap={gap} data-justify={justify} {...rest}>{children}</div>;
}

/** Quiet inline note: replaces bordered callouts. */
export function Note({ tone, icon, action, className = "", children, ...rest }: { tone?: "attention" | "positive" | "info" | "accent"; icon?: ReactNode; /** One compact action on the note's trailing edge (a retry, an undo) — render it with className="ui-note-action". */ action?: ReactNode; className?: string; children?: ReactNode } & Omit<ComponentPropsWithoutRef<"div">, "className" | "children">) {
  return <div className={`ui-note ${className}`.trim()} data-tone={tone} {...rest}>{icon}<div className="ui-note-body">{children}</div>{action ? <div className="ui-note-action-slot">{action}</div> : null}</div>;
}
