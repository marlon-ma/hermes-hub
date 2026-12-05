import Link from "next/link";
import type { ComponentPropsWithoutRef, HTMLAttributes, ReactNode, Ref } from "react";

export type TileTone = "accent" | "positive" | "info" | "attention" | "bare";

type TileBase = {
  /** Icon, avatar, or a StatusDot. Rendered in a tinted square unless tone="bare". */
  leading?: ReactNode;
  leadingTone?: TileTone;
  title: ReactNode;
  description?: ReactNode;
  /** Clamp the description to one or two lines. */
  clamp?: 1 | 2;
  /** Small facts under the description: status, owner, age, format. Each child becomes one item. */
  meta?: ReactNode;
  /** Right-hand side: a pill, a timestamp, a chevron, buttons. */
  trailing?: ReactNode;
  trailingStack?: boolean;
  size?: "sm" | "md" | "lg";
  align?: "center" | "start";
  /** Raised tiles float as their own card (use in a bare list); flat tiles sit in a Well or a list container. */
  raised?: boolean;
  selected?: boolean;
  /** Stagger index for entry animation. */
  index?: number;
  className?: string;
};

/** Button tiles accept a `ref` (React 19 passes it as a prop) so lists can restore keyboard focus to a row. */
type TileAsButton = TileBase & { href?: undefined; ref?: Ref<HTMLButtonElement> } & Omit<ComponentPropsWithoutRef<"button">, "className" | "title" | "children">;
type TileAsLink = TileBase & { href: string } & Omit<ComponentPropsWithoutRef<"a">, "className" | "title" | "children" | "href">;
type TileAsDiv = TileBase & { href?: undefined; static: true; /** Static tiles render a <div> by default; "label" makes the whole row toggle a control in its trailing slot. */ as?: "div" | "label" } & Omit<ComponentPropsWithoutRef<"div">, "className" | "title" | "children">;

function isLink(props: TileAsButton | TileAsLink | TileAsDiv): props is TileAsLink { return typeof props.href === "string"; }
function isStatic(props: TileAsButton | TileAsLink | TileAsDiv): props is TileAsDiv { return "static" in props && props.static === true; }

/**
 * One row in a list. Rows never draw a rule between them: they separate by
 * padding and answer hover / selection with tone. Renders a <button> by
 * default, a <Link> when `href` is set, a <div> when `static`.
 */
export function Tile(props: TileAsButton | TileAsLink | TileAsDiv) {
  const { leading, leadingTone, title, description, clamp, meta, trailing, trailingStack, size = "md", align = "center", raised, selected, index, className = "", ...rest } = props as TileBase & Record<string, unknown>;
  const shared = {
    className: `ui-tile ${index !== undefined ? "ui-rise" : ""} ${className}`.trim(),
    "data-leading": leading ? undefined : "false",
    "data-trailing": trailing ? undefined : "false",
    "data-size": size,
    "data-align": align,
    "data-raised": raised ? "true" : undefined,
    "data-selected": selected ? "true" : undefined,
    style: index !== undefined ? ({ "--i": index } as React.CSSProperties) : undefined,
  } as const;
  const body = (
    <>
      {leading ? <span className="ui-tile-leading" data-tone={leadingTone}>{leading}</span> : null}
      <span className="ui-tile-body">
        <span className="ui-tile-title">{title}</span>
        {description ? <span className="ui-tile-description" data-clamp={clamp}>{description}</span> : null}
        {meta ? <span className="ui-tile-meta">{meta}</span> : null}
      </span>
      {trailing ? <span className="ui-tile-trailing" data-stack={trailingStack ? "true" : undefined}>{trailing}</span> : null}
    </>
  );
  if (isLink(props)) {
    const { href, ...anchor } = rest as { href: string } & ComponentPropsWithoutRef<"a">;
    return <Link href={href} {...shared} {...anchor}>{body}</Link>;
  }
  if (isStatic(props)) {
    const { static: _static, as: staticTag, ...div } = rest as { static: true; as?: "div" | "label" } & ComponentPropsWithoutRef<"div">;
    void _static;
    const StaticTag = (staticTag ?? "div") as "div";
    return <StaticTag {...shared} {...div}>{body}</StaticTag>;
  }
  const button = rest as ComponentPropsWithoutRef<"button">;
  return <button type="button" {...shared} {...button}>{body}</button>;
}

/** Vertical list of tiles. Pass `well` to sit them on a recessed group. */
export function TileList({ gap = "md", well, as = "div", direction, className = "", children, ...rest }: { gap?: "md" | "lg"; well?: boolean; as?: "div" | "ul" | "ol"; /** "row" lays compact tiles out as a wrapping strip. */ direction?: "column" | "row"; className?: string; children?: ReactNode } & Omit<HTMLAttributes<HTMLElement>, "className" | "children">) {
  const Tag = as as "div";
  const list = <Tag className={`ui-tile-list ${className}`.trim()} data-gap={gap} data-direction={direction === "row" ? "row" : undefined} {...(rest as HTMLAttributes<HTMLDivElement>)}>{children}</Tag>;
  return well ? <div className="ui-well">{list}</div> : list;
}

/** Status dot — replaces the coloured left stripe. */
export function StatusDot({ tone, live, className = "", ...rest }: { tone?: "positive" | "info" | "attention" | "accent" | "muted"; live?: boolean; className?: string } & Omit<ComponentPropsWithoutRef<"span">, "className">) {
  return <span aria-hidden="true" className={`ui-dot ${className}`.trim()} data-tone={tone} data-live={live ? "true" : undefined} {...rest} />;
}
