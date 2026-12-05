// Curated, searchable toolkit catalog for the personal Composio platform
// (plan Task 7, review doc §3b). The catalog surfaced to users is the
// REVIEWED intersection — Hermes' hand-maintained review registry merged with
// the deny-by-default policy catalog — never Composio's raw toolkit list.
// "1000+ apps supported by Composio" is NOT "1000+ approved by Hermes", and
// this module structurally cannot claim otherwise: it only ever emits rows
// present in REVIEWED_TOOLKITS.
//
// This module is pure by injection (repo pattern: testable core, server-only
// wrapper): it reads no environment and holds no secrets. Remote toolkit
// metadata (name/logo/categories — public data) arrives through an injected
// source built on the shared Composio transport; the API key lives inside
// that transport, sourced from the server-only ./config module by the route.
//
// Security posture:
// - Policy badges are COUNTS only. Tool slugs, argument schemas, and any
//   other per-tool detail never appear in catalog output — for blocked
//   entries or otherwise.
// - Blocked toolkits are absent from the default listing and, when
//   explicitly requested, surface only slug/name/category/reviewState.
// - The metadata cache is keyed globally because the data is public; no user
//   scoping, no user data, no credentials pass through it.

import { ComposioApiError } from "./client.ts";
import type { ToolPolicyEntry } from "./policy.ts";
import { PERSONAL_TOOL_POLICY_CATALOG } from "./policy-catalog.ts";
import type { ComposioTransport } from "./transport.ts";

// ---- Review registry -----------------------------------------------------

// "unreviewed": present in Composio and connectable, but nobody here has read
// its tool schemas. Distinct from "coming_soon" (reviewed, not yet enabled)
// and from "blocked" (reviewed and refused).
export type ToolkitReviewState =
  | "available"
  | "pilot"
  | "coming_soon"
  | "blocked"
  | "unreviewed";

export interface ToolkitCapabilities {
  /** Composio hosts the OAuth app; no Hermes-owned provider app needed. */
  managedAuth: boolean;
  /** Multiple private accounts per user for this toolkit. */
  multiAccount: boolean;
  /** Reviewed trigger recipes exist or are planned for this toolkit. */
  triggers: boolean;
  /**
   * The owner must connect an account before Saad can use this toolkit.
   *
   * False for the NO_AUTH toolkits (Instacart, Hacker News, Yelp, ~30 more):
   * they have no provider app to authorize and no key to hand over, so there
   * is nothing a connect flow could do. Offering "Add account" for one only
   * produced a link request Composio cannot answer — the app looked broken
   * when it was in fact ready to use.
   */
  requiresConnection: boolean;
}

export interface ReviewedToolkit {
  /** Composio toolkit slug, e.g. "github". */
  slug: string;
  /** Hermes display name. Never replaced by remote metadata. */
  name: string;
  /** Curated Hermes category, not Composio's taxonomy. */
  category: string;
  reviewState: ToolkitReviewState;
  capabilities: ToolkitCapabilities;
}

// Review process (docs/COMPOSIO_POLICY.md governs the policy side):
// A toolkit enters this registry via PR review only. Promotion path is
// coming_soon -> pilot -> available, and each promotion to pilot/available
// requires (1) at least one reviewed, non-blocked entry in the policy
// catalog (enforced by validateReviewRegistry below — a listing that claims
// availability with zero executable tools is a lie), (2) the privacy/data
// classification for the provider (plan Task 16), and (3) fixture tests for
// every policy entry. `blocked` is an explicit reviewed refusal — shown only
// on request so the UI can say "reviewed and not allowed" rather than
// pretending the toolkit does not exist.
export const REVIEWED_TOOLKITS: readonly ReviewedToolkit[] = [
  {
    slug: "github",
    name: "GitHub",
    category: "engineering",
    reviewState: "pilot",
    capabilities: {
      managedAuth: true,
      multiAccount: true,
      triggers: true,
      requiresConnection: true,
    },
  },
  {
    slug: "linear",
    name: "Linear",
    category: "engineering",
    reviewState: "pilot",
    capabilities: {
      managedAuth: true,
      multiAccount: true,
      triggers: true,
      requiresConnection: true,
    },
  },
  {
    slug: "notion",
    name: "Notion",
    category: "productivity",
    reviewState: "pilot",
    capabilities: {
      managedAuth: true,
      multiAccount: true,
      triggers: false,
      requiresConnection: true,
    },
  },
  {
    slug: "googlecalendar",
    name: "Google Calendar",
    category: "productivity",
    reviewState: "pilot",
    capabilities: {
      managedAuth: true,
      multiAccount: true,
      triggers: true,
      requiresConnection: true,
    },
  },
  {
    slug: "gmail",
    name: "Gmail",
    category: "communication",
    reviewState: "pilot",
    capabilities: {
      managedAuth: true,
      multiAccount: true,
      triggers: true,
      requiresConnection: true,
    },
  },
  {
    slug: "slack",
    name: "Slack",
    category: "communication",
    reviewState: "pilot",
    capabilities: {
      managedAuth: true,
      multiAccount: true,
      triggers: true,
      requiresConnection: true,
    },
  },
];

/** Toolkit slugs in `catalog` that carry at least one non-blocked entry. */
function toolkitsWithActivePolicy(
  catalog: readonly ToolPolicyEntry[],
): ReadonlySet<string> {
  const slugs = new Set<string>();
  for (const entry of catalog) {
    if (entry.decision !== "blocked") slugs.add(entry.toolkit);
  }
  return slugs;
}

/**
 * Structural invariants for the review registry:
 * - slugs are unique, lowercase, and non-empty;
 * - names are non-empty;
 * - `available` / `pilot` toolkits have at least one non-blocked entry in
 *   the policy catalog (a toolkit users can "use" must have at least one
 *   executable, reviewed tool — otherwise the listing overclaims).
 * Throws on the first violation; runs at import time for the seed so a
 * malformed registry can never serve a catalog request.
 */
export function validateReviewRegistry(
  registry: readonly ReviewedToolkit[] = REVIEWED_TOOLKITS,
  policyCatalog: readonly ToolPolicyEntry[] = PERSONAL_TOOL_POLICY_CATALOG,
): void {
  const seen = new Set<string>();
  const activePolicy = toolkitsWithActivePolicy(policyCatalog);
  for (const toolkit of registry) {
    if (typeof toolkit.slug !== "string" || toolkit.slug.trim().length === 0) {
      throw new Error("Composio review registry: toolkit slug must be non-empty");
    }
    if (toolkit.slug !== toolkit.slug.toLowerCase()) {
      throw new Error(
        `Composio review registry: slug "${toolkit.slug}" must be lowercase`,
      );
    }
    if (seen.has(toolkit.slug)) {
      throw new Error(
        `Composio review registry: duplicate toolkit slug "${toolkit.slug}"`,
      );
    }
    seen.add(toolkit.slug);
    if (typeof toolkit.name !== "string" || toolkit.name.trim().length === 0) {
      throw new Error(
        `Composio review registry: toolkit "${toolkit.slug}" is missing a display name`,
      );
    }
    if (
      (toolkit.reviewState === "available" || toolkit.reviewState === "pilot") &&
      !activePolicy.has(toolkit.slug)
    ) {
      throw new Error(
        `Composio review registry: toolkit "${toolkit.slug}" is marked ${toolkit.reviewState} but has no non-blocked policy catalog entry`,
      );
    }
  }
}

// Fail fast at import time: a registry that overclaims must never serve.
validateReviewRegistry();

// ---- Catalog building (pure) ---------------------------------------------

export const CATALOG_MAX_LIMIT = 50;
export const CATALOG_DEFAULT_LIMIT = 20;

export interface CatalogQueryOptions {
  /** Case-insensitive substring match on slug + display name. */
  search?: string;
  /** Exact Hermes category match. */
  category?: string;
  /** Slug of the last item of the previous page (exclusive). */
  cursor?: string;
  /** Page size, clamped to 1..CATALOG_MAX_LIMIT. */
  limit?: number;
  /** Include reviewed-and-blocked toolkits (without any tool detail). */
  includeBlocked?: boolean;
}

export interface PolicySummary {
  read: number;
  draft: number;
  approval: number;
}

export interface CatalogToolkitDto {
  slug: string;
  name: string;
  category: string;
  reviewState: ToolkitReviewState;
  /** Absent for blocked toolkits — no capability claims for refusals. */
  capabilities?: ToolkitCapabilities;
  /** Counts only — never tool slugs or schemas. Absent for blocked. */
  policySummary?: PolicySummary;
  /** Remote enrichment (public metadata); absent when degraded/unknown. */
  logoUrl?: string;
}

export interface CatalogPage {
  toolkits: CatalogToolkitDto[];
  nextCursor?: string;
  /** How many toolkits match the filter in total, across every page. Lets the
   *  client say "showing 50 of 1412" instead of implying it has them all. */
  totalMatching: number;
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return CATALOG_DEFAULT_LIMIT;
  return Math.min(CATALOG_MAX_LIMIT, Math.max(1, Math.floor(limit)));
}

/** Per-toolkit counts of non-blocked policy entries, by decision. */
function summarizePolicies(
  policyCatalog: readonly ToolPolicyEntry[],
  toolkitSlug: string,
): PolicySummary {
  const summary: PolicySummary = { read: 0, draft: 0, approval: 0 };
  for (const entry of policyCatalog) {
    if (entry.toolkit !== toolkitSlug) continue;
    if (entry.decision === "blocked") continue; // never counted, never named
    summary[entry.decision] += 1;
  }
  return summary;
}

/**
 * A toolkit's position in the listing: reviewed ones first, then everything
 * else alphabetically.
 *
 * Sorting by slug alone was fine when the registry held the seven reviewed
 * toolkits. It stopped being fine the moment the registry opened to all 1,412:
 * gmail sorts 541st, github 534th, linkedin 737th, slack 1153rd, so the first
 * pages of Discover were 300 alphabetically-early apps nobody asked for and
 * none of the ones they did.
 *
 * The rank is part of the cursor key, not applied after paging, so pages still
 * concatenate to exactly the full filtered listing with no repeats or gaps.
 */
function sortKey(toolkit: ReviewedToolkit): string {
  return `${toolkit.reviewState === "unreviewed" ? "1" : "0"}:${toolkit.slug}`;
}

/**
 * Pure catalog assembly: review registry ∩ policy badge summary, filtered,
 * sorted reviewed-first then by slug, paginated by an exclusive cursor over
 * that same order. Deterministic — identical inputs produce identical pages,
 * and pages concatenate to the full filtered listing.
 */
export function buildCatalog(
  reviewRegistry: readonly ReviewedToolkit[],
  policyCatalog: readonly ToolPolicyEntry[],
  opts: CatalogQueryOptions = {},
): CatalogPage {
  const search = opts.search?.trim().toLowerCase() ?? "";
  const category = opts.category?.trim() ?? "";
  const limit = clampLimit(opts.limit);
  const cursor = opts.cursor ?? "";

  const filtered = reviewRegistry
    .filter((toolkit) => {
      if (toolkit.reviewState === "blocked" && opts.includeBlocked !== true) {
        return false;
      }
      if (category !== "" && toolkit.category !== category) return false;
      if (search !== "") {
        const haystack = `${toolkit.slug}\n${toolkit.name}`.toLowerCase();
        if (!haystack.includes(search)) return false;
      }
      return true;
    })
    .sort((a, b) => {
      const left = sortKey(a);
      const right = sortKey(b);
      return left < right ? -1 : left > right ? 1 : 0;
    });

  const afterCursor =
    cursor === "" ? filtered : filtered.filter((toolkit) => sortKey(toolkit) > cursor);
  const page = afterCursor.slice(0, limit);

  const toolkits = page.map((toolkit): CatalogToolkitDto => {
    if (toolkit.reviewState === "blocked") {
      // Reviewed refusal: identity only. No capabilities, no policy counts,
      // and (like every row) no tool slugs or schemas.
      return {
        slug: toolkit.slug,
        name: toolkit.name,
        category: toolkit.category,
        reviewState: "blocked",
      };
    }
    return {
      slug: toolkit.slug,
      name: toolkit.name,
      category: toolkit.category,
      reviewState: toolkit.reviewState,
      capabilities: { ...toolkit.capabilities },
      policySummary: summarizePolicies(policyCatalog, toolkit.slug),
    };
  });

  const result: CatalogPage = { toolkits, totalMatching: filtered.length };
  if (afterCursor.length > limit) {
    result.nextCursor = sortKey(page[page.length - 1]);
  }
  return result;
}

/** Parses catalog query options from route search params (testable core). */
export function parseCatalogQuery(params: URLSearchParams): CatalogQueryOptions {
  const opts: CatalogQueryOptions = {};
  const search = params.get("search");
  if (search !== null && search.trim() !== "") opts.search = search.trim();
  const category = params.get("category");
  if (category !== null && category.trim() !== "") opts.category = category.trim();
  const cursor = params.get("cursor");
  if (cursor !== null && cursor !== "") opts.cursor = cursor;
  const rawLimit = params.get("limit");
  if (rawLimit !== null && rawLimit !== "") {
    const parsed = Number.parseInt(rawLimit, 10);
    if (Number.isFinite(parsed)) opts.limit = parsed;
  }
  if (params.get("includeBlocked") === "true") opts.includeBlocked = true;
  return opts;
}

// ---- Toolkit display names ----------------------------------------------

// Slugs that do not survive a naive capitalization. The catalog carries proper
// names for all 1400+ toolkits, but it loads asynchronously and a connected
// account renders before it arrives — so these are what the owner reads in the
// meantime, and "googlecalendar" is not a word.
const SLUG_NAMES: Readonly<Record<string, string>> = {
  googlecalendar: "Google Calendar",
  googledocs: "Google Docs",
  googledrive: "Google Drive",
  googlemeet: "Google Meet",
  googlesheets: "Google Sheets",
  googletasks: "Google Tasks",
  linkedin: "LinkedIn",
  onedrive: "OneDrive",
  quickbooks: "QuickBooks",
  youtube: "YouTube",
};

/**
 * A readable app name for a toolkit slug.
 *
 * Prefers the loaded catalog's own name, then a hand-written one, then a
 * humanized slug. The fallback used to be the raw slug, which rendered
 * "github" and "gmail" as lowercase machine text among otherwise branded rows.
 */
export function toolkitDisplayName(
  slug: string,
  catalog: readonly { name: string; slug: string }[] = [],
): string {
  const known = catalog.find((toolkit) => toolkit.slug === slug)?.name;
  if (known) return known;
  if (SLUG_NAMES[slug]) return SLUG_NAMES[slug];
  return slug
    .split(/[_-]/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

// ---- Public toolkit metadata (remote enrichment + cache) -----------------

/** Public, non-secret toolkit metadata from Composio's catalog. */
export interface PublicToolkitMetadata {
  slug: string;
  name: string | null;
  logoUrl: string | null;
  categories: readonly string[];
  /** False when the toolkit authenticates as NO_AUTH — nothing to connect. */
  requiresConnection: boolean;
  /** Composio hosts the provider app for at least one auth scheme. */
  managedAuth: boolean;
}

export interface ToolkitMetadataSource {
  /** Fetches public metadata for the given slugs. Throws on failure. */
  fetchToolkitMetadata(
    slugs: readonly string[],
  ): Promise<ReadonlyMap<string, PublicToolkitMetadata>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(obj: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

function parseCategories(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const categories: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.length > 0) {
      categories.push(item);
    } else if (isRecord(item)) {
      const name = readString(item, "name", "slug", "id");
      if (name !== null) categories.push(name);
    }
  }
  return categories;
}

/**
 * Auth support for one toolkit row, from either catalog shape.
 *
 * Verified 2026-08-28 against the live v3.1 API — the two endpoints disagree:
 * GET /toolkits (list) carries `no_auth: boolean` plus `auth_schemes: [...]`,
 * while GET /toolkits/{slug} carries neither and states the mode inside
 * `auth_config_details: [{ mode: "NO_AUTH" | "OAUTH2" | ... }]`. Both carry
 * `composio_managed_auth_schemes`. Anything unrecognized is read as "a
 * connection is needed": the honest default, since an unnecessary connect
 * button is a smaller failure than hiding a necessary one.
 */
function parseAuthSupport(
  row: Record<string, unknown>,
): { managedAuth: boolean; requiresConnection: boolean } {
  const managedSchemes = row.composio_managed_auth_schemes;
  const managedAuth = Array.isArray(managedSchemes) && managedSchemes.length > 0;

  if (typeof row.no_auth === "boolean") {
    return { managedAuth, requiresConnection: !row.no_auth };
  }
  const schemes = row.auth_schemes;
  if (Array.isArray(schemes) && schemes.length > 0) {
    const noAuth = schemes.every(
      (scheme) => typeof scheme === "string" && scheme.toUpperCase() === "NO_AUTH",
    );
    return { managedAuth, requiresConnection: !noAuth };
  }
  const details = row.auth_config_details;
  if (Array.isArray(details) && details.length > 0) {
    const noAuth = details.every(
      (detail) =>
        isRecord(detail) &&
        typeof detail.mode === "string" &&
        detail.mode.toUpperCase() === "NO_AUTH",
    );
    return { managedAuth, requiresConnection: !noAuth };
  }
  return { managedAuth, requiresConnection: true };
}

/**
 * Metadata source over the shared Composio transport. Public catalog data
 * only — no user scoping and no account material flows through here. The
 * transport carries the API key internally; it never appears in this module.
 */
export function createComposioToolkitMetadataSource(
  transport: ComposioTransport,
): ToolkitMetadataSource {
  return {
    async fetchToolkitMetadata(slugs) {
      // Verified 2026-08-26 against the live v3 API: GET /toolkits has NO
      // slug-filter parameter (a `toolkit_slugs` query is silently ignored
      // and pages the whole public catalog, so wanted slugs can fall outside
      // the returned page). Each approved slug is therefore fetched via
      // GET /toolkits/{slug}. Public catalog data only; a 404 for one slug
      // just omits its metadata, any other failure throws so the cache can
      // degrade to its last known view.
      const metadata = new Map<string, PublicToolkitMetadata>();
      for (const requested of slugs) {
        const path = `/toolkits/${encodeURIComponent(requested)}`;
        const response = await transport.request({ method: "GET", path });
        if (response.status === 404) continue;
        if (response.status < 200 || response.status >= 300) {
          throw new ComposioApiError(
            `Composio GET ${path} failed with status ${response.status}`,
            response.status,
            path,
          );
        }
        const row = response.json;
        if (!isRecord(row)) continue;
        const slug = readString(row, "slug")?.toLowerCase() ?? null;
        if (slug === null || slug !== requested.toLowerCase()) continue;
        const meta = isRecord(row.meta) ? row.meta : {};
        metadata.set(slug, {
          slug,
          name: readString(row, "name"),
          ...parseAuthSupport(row),
          // Verified 2026-08-26: the logo lives at meta.logo (e.g.
          // https://logos.composio.dev/api/github), categories at
          // meta.categories as [{ name, slug }]. Top-level fallbacks kept
          // for tolerance.
          logoUrl: readString(meta, "logo", "logo_url") ?? readString(row, "logo", "logo_url"),
          categories: parseCategories(meta.categories ?? row.categories),
        });
      }
      return metadata;
    },
  };
}

/** Hard stop on paging, so a runaway cursor cannot loop forever. */
const TOOLKIT_LIST_MAX_PAGES = 10;

/**
 * Every public toolkit, via the paged LIST endpoint.
 *
 * The per-slug source above exists because GET /toolkits ignores a slug filter
 * — which is exactly what makes it right here: one call returns the whole
 * public catalog (~1,400 toolkits over two pages) instead of a round trip per
 * slug. Public catalog data only; no user scoping, no account material.
 */
export async function fetchAllComposioToolkits(
  transport: ComposioTransport,
): Promise<PublicToolkitMetadata[]> {
  const out: PublicToolkitMetadata[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;

  for (let page = 0; page < TOOLKIT_LIST_MAX_PAGES; page += 1) {
    const path = "/toolkits";
    const response = await transport.request({
      method: "GET",
      path,
      ...(cursor === null ? {} : { query: { cursor } }),
    });
    if (response.status < 200 || response.status >= 300) {
      throw new ComposioApiError(
        `Composio GET ${path} failed with status ${response.status}`,
        response.status,
        path,
      );
    }
    const body = response.json;
    if (!isRecord(body) || !Array.isArray(body.items)) break;
    for (const row of body.items) {
      if (!isRecord(row)) continue;
      const slug = readString(row, "slug")?.toLowerCase() ?? null;
      if (slug === null || seen.has(slug)) continue;
      seen.add(slug);
      const meta = isRecord(row.meta) ? row.meta : {};
      out.push({
        slug,
        name: readString(row, "name"),
        ...parseAuthSupport(row),
        logoUrl: readString(meta, "logo", "logo_url") ?? readString(row, "logo", "logo_url"),
        categories: parseCategories(meta.categories ?? row.categories),
      });
    }
    const next = readString(body, "next_cursor", "nextCursor");
    if (next === null) break;
    cursor = next;
  }
  return out;
}

export const TOOLKIT_METADATA_TTL_MS = 15 * 60 * 1000;

export interface ToolkitMetadataLookup {
  /** Cached metadata; degraded=true means the remote fetch failed and the
   *  (possibly empty, possibly stale) local view is being served instead. */
  get(): Promise<{
    metadata: ReadonlyMap<string, PublicToolkitMetadata>;
    degraded: boolean;
  }>;
}

const EMPTY_METADATA: ReadonlyMap<string, PublicToolkitMetadata> = new Map();

/**
 * Globally-keyed cache over one fixed slug set (public data — no user
 * scoping, plan Task 7 step 3). Semantics:
 * - fresh entry: served without a remote call;
 * - expired/missing: refetched; success replaces the entry;
 * - fetch failure: serves the last known metadata (even stale) with
 *   degraded=true, or an empty map when nothing was ever fetched. A remote
 *   outage therefore never breaks the catalog route.
 */
export function createToolkitMetadataCache(
  source: ToolkitMetadataSource,
  slugs: readonly string[],
  opts: { ttlMs?: number; now?: () => number } = {},
): ToolkitMetadataLookup {
  const ttlMs = opts.ttlMs ?? TOOLKIT_METADATA_TTL_MS;
  const now = opts.now ?? (() => Date.now());
  let cached: {
    metadata: ReadonlyMap<string, PublicToolkitMetadata>;
    fetchedAt: number;
  } | null = null;

  return {
    async get() {
      if (cached !== null && now() - cached.fetchedAt < ttlMs) {
        return { metadata: cached.metadata, degraded: false };
      }
      try {
        const metadata = await source.fetchToolkitMetadata(slugs);
        cached = { metadata, fetchedAt: now() };
        return { metadata, degraded: false };
      } catch {
        // Degraded: serve the reviewed registry without remote enrichment
        // (stale metadata if we ever had it). Error details stay out of the
        // response; the route reports only degraded=true.
        return { metadata: cached?.metadata ?? EMPTY_METADATA, degraded: true };
      }
    },
  };
}

/** Non-blocked registry slugs — the only slugs worth enriching remotely. */
export function enrichableToolkitSlugs(
  registry: readonly ReviewedToolkit[] = REVIEWED_TOOLKITS,
): string[] {
  return registry
    .filter((toolkit) => toolkit.reviewState !== "blocked")
    .map((toolkit) => toolkit.slug)
    .sort();
}

/**
 * Every toolkit Composio publishes, as a registry entry.
 *
 * The curated `REVIEWED_TOOLKITS` entries win where they exist — they carry a
 * hand-written display name, a Hermes category, and a review state earned
 * through the process documented above. Everything else is listed as
 * `unreviewed`: reachable and connectable, but honestly labelled as something
 * no one here has read the schemas for. Per-tool risk is decided at execution
 * time (reads run, unreviewed writes need the owner's approval), so listing a
 * toolkit is not a claim that it is safe to write through — only that it is
 * available.
 *
 * Uses the LIST endpoint, not the per-slug fetch: 1,412 toolkits is two paged
 * requests one way and 1,412 round trips the other.
 */
export function registryFromRemoteToolkits(
  remote: readonly PublicToolkitMetadata[],
  reviewed: readonly ReviewedToolkit[] = REVIEWED_TOOLKITS,
): ReviewedToolkit[] {
  const curated = new Map(reviewed.map((toolkit) => [toolkit.slug, toolkit]));
  const out: ReviewedToolkit[] = [...reviewed];
  for (const entry of remote) {
    if (curated.has(entry.slug)) continue;
    out.push({
      slug: entry.slug,
      name: entry.name ?? entry.slug,
      category: entry.categories[0] ?? "other",
      reviewState: "unreviewed",
      // Auth support is read from the same listing, not assumed: a NO_AUTH
      // toolkit gets requiresConnection=false so nothing offers to connect it,
      // and multiAccount follows — an app with no accounts cannot have two.
      // `triggers` stays false until a reviewed recipe exists for the toolkit.
      capabilities: {
        managedAuth: entry.managedAuth,
        multiAccount: entry.requiresConnection,
        triggers: false,
        requiresConnection: entry.requiresConnection,
      },
    });
  }
  return out;
}

// ---- Route-facing assembly -----------------------------------------------

export interface CatalogResponse {
  toolkits: CatalogToolkitDto[];
  nextCursor?: string;
  degraded?: boolean;
  /** Total matches across all pages, so the UI can be honest about how much
   *  of the 1,400-toolkit catalog the current view actually shows. */
  totalMatching: number;
}

/**
 * Builds the full route response: pure catalog page plus best-effort remote
 * enrichment. When the metadata lookup is degraded the reviewed registry is
 * served as-is with degraded=true — the route works fully without Composio.
 */
export async function buildCatalogResponse(
  opts: CatalogQueryOptions,
  deps: {
    metadata: ToolkitMetadataLookup;
    registry?: readonly ReviewedToolkit[];
    policyCatalog?: readonly ToolPolicyEntry[];
  },
): Promise<CatalogResponse> {
  const registry = deps.registry ?? REVIEWED_TOOLKITS;
  const policyCatalog = deps.policyCatalog ?? PERSONAL_TOOL_POLICY_CATALOG;
  const page = buildCatalog(registry, policyCatalog, opts);
  const { metadata, degraded } = await deps.metadata.get();

  const toolkits = page.toolkits.map((toolkit) => {
    if (toolkit.reviewState === "blocked") return toolkit; // identity only
    const remote = metadata.get(toolkit.slug);
    if (remote?.logoUrl) {
      return { ...toolkit, logoUrl: remote.logoUrl };
    }
    return toolkit;
  });

  const response: CatalogResponse = { toolkits, totalMatching: page.totalMatching };
  if (page.nextCursor !== undefined) response.nextCursor = page.nextCursor;
  if (degraded) response.degraded = true;
  return response;
}
