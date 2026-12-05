import "server-only";

/**
 * The Hub's public base URL for Slack deep links, or "" when unset.
 *
 * No hardcoded fallback on purpose — mirrors runtime-worker/slack_format.py's
 * hub_base(). A stale default (e.g. a staging host) silently mislinks every
 * deployment that forgets to set this. Callers must treat "" as "omit the
 * deep link", never substitute a guessed host.
 */
export function hubBase(): string {
  return (process.env.HERMES_HUB_URL || process.env.NEXT_PUBLIC_SITE_URL || "").trim().replace(/\/$/, "");
}
