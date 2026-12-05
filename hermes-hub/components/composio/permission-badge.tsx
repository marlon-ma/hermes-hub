"use client";

import { Ban, Clock, Eye, FlaskConical, PenLine, ShieldCheck, Unplug, Zap } from "lucide-react";
import {
  GitHubLogo,
  GoogleLogo,
  LinearLogo,
  NotionLogo,
  SlackLogo,
} from "@/components/brand-logos";
import { Pill, type PillTone } from "@/components/ui";

// Shared visual atoms for the Composio app directory: capability/review
// badges, toolkit brand marks, and the timestamp formatter every row needs.
// Kept in the leaf-most file so directory, drawer, and list components can
// all import from here without cycles.

export type PermissionBadgeKind =
  | "read"
  | "draft"
  | "approval"
  | "triggers"
  | "blocked"
  | "pilot"
  | "coming_soon"
  | "no_connection";

const BADGES: Record<PermissionBadgeKind, { icon: React.ReactElement; label: string; tone: PillTone }> = {
  read: { icon: <Eye aria-hidden="true" size={11} />, label: "Read", tone: "positive" },
  draft: { icon: <PenLine aria-hidden="true" size={11} />, label: "Draft", tone: "accent" },
  // Amber (approval) has no token tone; composio.css tints it via data-kind.
  approval: { icon: <ShieldCheck aria-hidden="true" size={11} />, label: "Acts with approval", tone: "neutral" },
  triggers: { icon: <Zap aria-hidden="true" size={11} />, label: "Triggers", tone: "info" },
  blocked: { icon: <Ban aria-hidden="true" size={11} />, label: "Not allowed", tone: "attention" },
  pilot: { icon: <FlaskConical aria-hidden="true" size={11} />, label: "Pilot", tone: "info" },
  coming_soon: { icon: <Clock aria-hidden="true" size={11} />, label: "Coming soon", tone: "neutral" },
  // NO_AUTH toolkits: usable as they are. The badge exists so the row explains
  // itself before the owner taps looking for a connect button that isn't there.
  no_connection: { icon: <Unplug aria-hidden="true" size={11} />, label: "No sign-in needed", tone: "neutral" },
};

/** Compact tonal pill naming one thing Saad may (or may not) do with a toolkit. */
export function PermissionBadge({ count, kind }: { count?: number; kind: PermissionBadgeKind }) {
  const badge = BADGES[kind];
  return (
    <Pill className="connector-badge" data-kind={kind} tone={badge.tone}>
      {badge.icon}
      {badge.label}
      {typeof count === "number" && count > 0 ? ` · ${count}` : ""}
    </Pill>
  );
}

const BRAND_MARKS: Record<string, (size: number) => React.ReactElement> = {
  github: (size) => <GitHubLogo size={size} />,
  gmail: (size) => <GoogleLogo size={size} />,
  googlecalendar: (size) => <GoogleLogo size={size} />,
  linear: (size) => <LinearLogo size={size} />,
  notion: (size) => <NotionLogo size={size} />,
  slack: (size) => <SlackLogo size={size} />,
};

/**
 * The brand mark for a toolkit slug, falling back to a letter glyph for
 * toolkits without a bundled logo. Render inside a `.connector-logo` chip.
 */
export function ToolkitLogo({ size = 18, slug }: { size?: number; slug: string }) {
  const mark = BRAND_MARKS[slug];
  if (mark) return mark(size);
  return (
    <span aria-hidden="true" className="connector-toolkit-glyph">
      {(slug[0] ?? "?").toUpperCase()}
    </span>
  );
}

/** Shimmer placeholder shaped like one account / toolkit tile, shown while a list is still loading. */
export function ShimmerTile() {
  return (
    <div aria-hidden="true" className="ui-tile connector-account-row connector-account-row-shimmer" data-trailing="false">
      <span className="connector-shimmer-dot" />
      <div className="connector-account-main">
        <div className="connector-shimmer-line connector-shimmer-line-title" />
        <div className="connector-shimmer-line connector-shimmer-line-meta" />
      </div>
    </div>
  );
}

/** Account health as a dot tone: green / amber / gray. */
export function accountStatusTone(status: "active" | "disabled" | "revoked" | "error"): "positive" | "attention" | "muted" {
  if (status === "active") return "positive";
  if (status === "error") return "attention";
  return "muted";
}

/** One name for an account everywhere: label first, then masked hint. */
export function composioAccountName(account: { label: string | null; providerHint: string | null }): string {
  return account.label || account.providerHint || "Connected account";
}

const ACRONYMS = new Set(["ai", "crm", "hr", "sms", "url", "seo", "erp", "api", "iot", "llm"]);

/** "ai sales tools" → "AI sales tools", "crm" → "CRM", "developer tools" → "Developer tools". */
export function categoryLabel(category: string): string {
  if (category.length === 0) return category;
  return category
    .split(" ")
    .map((word, index) => {
      const bare = word.toLowerCase();
      if (ACRONYMS.has(bare)) return bare.toUpperCase();
      return index === 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word;
    })
    .join(" ");
}

export function formatTimestamp(value: string | null): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date);
}
