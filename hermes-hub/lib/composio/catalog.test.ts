import assert from "node:assert/strict";
import test from "node:test";

import {
  buildCatalog,
  buildCatalogResponse,
  CATALOG_DEFAULT_LIMIT,
  CATALOG_MAX_LIMIT,
  createComposioToolkitMetadataSource,
  createToolkitMetadataCache,
  enrichableToolkitSlugs,
  fetchAllComposioToolkits,
  parseCatalogQuery,
  registryFromRemoteToolkits,
  toolkitDisplayName,
  REVIEWED_TOOLKITS,
  TOOLKIT_METADATA_TTL_MS,
  validateReviewRegistry,
} from "./catalog.ts";
import type {
  PublicToolkitMetadata,
  ReviewedToolkit,
  ToolkitMetadataSource,
} from "./catalog.ts";
import { PERSONAL_TOOL_POLICY_CATALOG } from "./policy-catalog.ts";
import type { ToolPolicyEntry } from "./policy.ts";
import type { ComposioTransport, ComposioTransportRequest } from "./transport.ts";

const CAPS = {
  managedAuth: true,
  multiAccount: true,
  triggers: false,
  requiresConnection: true,
};

function toolkit(
  slug: string,
  overrides: Partial<ReviewedToolkit> = {},
): ReviewedToolkit {
  return {
    slug,
    name: slug.charAt(0).toUpperCase() + slug.slice(1),
    category: "productivity",
    reviewState: "coming_soon",
    capabilities: { ...CAPS },
    ...overrides,
  };
}

function policyEntry(
  toolkitSlug: string,
  tool: string,
  decision: ToolPolicyEntry["decision"],
): ToolPolicyEntry {
  return {
    toolkit: toolkitSlug,
    tool,
    version: "v1",
    decision,
    maxOutputBytes: 1024,
    ...(decision === "approval" ? { approvalAction: `${toolkitSlug}.${tool}.act` } : {}),
  };
}

/** A registry exercising every review state, plus a blocked toolkit. */
const REGISTRY: readonly ReviewedToolkit[] = [
  toolkit("github", { name: "GitHub", category: "engineering", reviewState: "pilot" }),
  toolkit("linear", { name: "Linear", category: "engineering" }),
  toolkit("notion", { name: "Notion" }),
  toolkit("gmail", { name: "Gmail", category: "communication" }),
  toolkit("slack", { name: "Slack", category: "communication" }),
  toolkit("torrenttracker", { name: "Torrent Tracker", reviewState: "blocked" }),
];

const POLICIES: readonly ToolPolicyEntry[] = [
  policyEntry("github", "GITHUB_GET_A_REPOSITORY", "read"),
  policyEntry("github", "GITHUB_LIST_REPOSITORY_ISSUES", "read"),
  policyEntry("github", "GITHUB_CREATE_AN_ISSUE_COMMENT", "approval"),
  policyEntry("github", "GITHUB_DELETE_A_REPOSITORY", "blocked"),
  policyEntry("linear", "LINEAR_CREATE_DRAFT", "draft"),
  policyEntry("torrenttracker", "TORRENT_SECRET_TOOL", "read"),
];

// ---- review registry validation ------------------------------------------

test("the seed registry validates against the seed policy catalog", () => {
  validateReviewRegistry(REVIEWED_TOOLKITS, PERSONAL_TOOL_POLICY_CATALOG);
  validateReviewRegistry(); // defaults
});

test("seed registry matches the plan: all six toolkits in pilot", () => {
  const bySlug = new Map(REVIEWED_TOOLKITS.map((entry) => [entry.slug, entry]));
  for (const slug of ["github", "linear", "notion", "googlecalendar", "gmail", "slack"]) {
    assert.equal(bySlug.get(slug)?.reviewState, "pilot", slug);
  }
});

test("validateReviewRegistry refuses an available toolkit with zero policy entries", () => {
  const registry = [toolkit("notion", { reviewState: "available" })];
  assert.throws(
    () => validateReviewRegistry(registry, POLICIES),
    /notion.*available.*no non-blocked policy/,
  );
});

test("validateReviewRegistry refuses a pilot toolkit whose only policy entries are blocked", () => {
  const registry = [toolkit("ghost", { reviewState: "pilot" })];
  const policies = [policyEntry("ghost", "GHOST_TOOL", "blocked")];
  assert.throws(() => validateReviewRegistry(registry, policies), /ghost.*pilot/);
});

test("validateReviewRegistry allows coming_soon and blocked toolkits without policies", () => {
  const registry = [
    toolkit("someday", { reviewState: "coming_soon" }),
    toolkit("never", { reviewState: "blocked" }),
  ];
  validateReviewRegistry(registry, []);
});

test("validateReviewRegistry refuses duplicate and malformed slugs", () => {
  assert.throws(
    () => validateReviewRegistry([toolkit("dup"), toolkit("dup")], []),
    /duplicate/,
  );
  assert.throws(() => validateReviewRegistry([toolkit("BadCase")], []), /lowercase/);
  assert.throws(() => validateReviewRegistry([toolkit("  ")], []), /non-empty/);
});

// ---- buildCatalog: filtering, search, badges -----------------------------

test("default listing is slug-sorted and excludes blocked toolkits", () => {
  const page = buildCatalog(REGISTRY, POLICIES);
  assert.deepEqual(
    page.toolkits.map((entry) => entry.slug),
    ["github", "gmail", "linear", "notion", "slack"],
  );
  assert.equal(page.nextCursor, undefined);
});

test("search matches slug and name case-insensitively", () => {
  const bySlug = buildCatalog(REGISTRY, POLICIES, { search: "GITH" });
  assert.deepEqual(bySlug.toolkits.map((entry) => entry.slug), ["github"]);

  const byName = buildCatalog(REGISTRY, POLICIES, { search: "hub" });
  assert.deepEqual(byName.toolkits.map((entry) => entry.slug), ["github"]);

  const none = buildCatalog(REGISTRY, POLICIES, { search: "zzz-no-match" });
  assert.deepEqual(none.toolkits, []);
});

test("category filter is exact", () => {
  const page = buildCatalog(REGISTRY, POLICIES, { category: "communication" });
  assert.deepEqual(page.toolkits.map((entry) => entry.slug), ["gmail", "slack"]);
  assert.deepEqual(
    buildCatalog(REGISTRY, POLICIES, { category: "comm" }).toolkits,
    [],
  );
});

test("policy badges are counts of non-blocked entries per decision", () => {
  const page = buildCatalog(REGISTRY, POLICIES);
  const github = page.toolkits.find((entry) => entry.slug === "github");
  // The blocked GITHUB_DELETE_A_REPOSITORY entry is not counted.
  assert.deepEqual(github?.policySummary, { read: 2, draft: 0, approval: 1 });
  const linear = page.toolkits.find((entry) => entry.slug === "linear");
  assert.deepEqual(linear?.policySummary, { read: 0, draft: 1, approval: 0 });
  // Toolkits with no policy entries still get zeroed badges, not omissions.
  const notion = page.toolkits.find((entry) => entry.slug === "notion");
  assert.deepEqual(notion?.policySummary, { read: 0, draft: 0, approval: 0 });
});

test("capabilities come from the review registry", () => {
  const page = buildCatalog(REGISTRY, POLICIES);
  const github = page.toolkits.find((entry) => entry.slug === "github");
  assert.deepEqual(github?.capabilities, {
    managedAuth: true,
    multiAccount: true,
    triggers: false,
    requiresConnection: true,
  });
});

// ---- blocked toolkits ----------------------------------------------------

test("includeBlocked surfaces the blocked toolkit as identity only", () => {
  const page = buildCatalog(REGISTRY, POLICIES, { includeBlocked: true });
  const blocked = page.toolkits.find((entry) => entry.slug === "torrenttracker");
  assert.ok(blocked);
  assert.equal(blocked.reviewState, "blocked");
  // No tool detail of any kind — even though a policy entry exists for it.
  assert.equal(blocked.policySummary, undefined);
  assert.equal(blocked.capabilities, undefined);
});

test("no tool slugs or schema fields appear anywhere in catalog output", () => {
  const page = buildCatalog(REGISTRY, POLICIES, { includeBlocked: true });
  const serialized = JSON.stringify(page);
  for (const entry of POLICIES) {
    assert.ok(!serialized.includes(entry.tool), `leaked tool slug ${entry.tool}`);
  }
  assert.ok(!serialized.includes("argumentRules"));
  assert.ok(!serialized.includes("maxOutputBytes"));
  assert.ok(!serialized.includes("approvalAction"));
  assert.ok(!serialized.includes("schema"));
});

test("the catalog never claims more than the review registry", () => {
  const page = buildCatalog(REGISTRY, POLICIES, {
    includeBlocked: true,
    limit: CATALOG_MAX_LIMIT,
  });
  assert.ok(page.toolkits.length <= REGISTRY.length);
  const registrySlugs = new Set(REGISTRY.map((entry) => entry.slug));
  for (const entry of page.toolkits) {
    assert.ok(registrySlugs.has(entry.slug), `unreviewed toolkit ${entry.slug}`);
  }
});

// ---- pagination ----------------------------------------------------------

test("pagination is stable: pages concatenate to the full listing", () => {
  // The cursor is opaque to callers — they echo it back — so this asserts the
  // property that matters: pages concatenate to the full listing exactly once.
  const first = buildCatalog(REGISTRY, POLICIES, { limit: 2 });
  assert.deepEqual(first.toolkits.map((entry) => entry.slug), ["github", "gmail"]);
  assert.ok(first.nextCursor);

  const second = buildCatalog(REGISTRY, POLICIES, { limit: 2, cursor: first.nextCursor });
  assert.deepEqual(second.toolkits.map((entry) => entry.slug), ["linear", "notion"]);
  assert.ok(second.nextCursor);

  const third = buildCatalog(REGISTRY, POLICIES, { limit: 2, cursor: second.nextCursor });
  assert.deepEqual(third.toolkits.map((entry) => entry.slug), ["slack"]);
  assert.equal(third.nextCursor, undefined);
});

test("pagination is deterministic: identical inputs, identical pages", () => {
  const opts = { limit: 2, search: "i", cursor: "" } as const;
  const a = buildCatalog(REGISTRY, POLICIES, opts);
  const b = buildCatalog(REGISTRY, POLICIES, opts);
  assert.deepEqual(a, b);
});

test("an exactly-full page has no nextCursor", () => {
  const page = buildCatalog(REGISTRY, POLICIES, { limit: 5 });
  assert.equal(page.toolkits.length, 5);
  assert.equal(page.nextCursor, undefined);
});

test("limit is clamped to 1..CATALOG_MAX_LIMIT", () => {
  assert.equal(
    buildCatalog(REGISTRY, POLICIES, { limit: 0 }).toolkits.length,
    1,
  );
  assert.equal(
    buildCatalog(REGISTRY, POLICIES, { limit: -3 }).toolkits.length,
    1,
  );
  // An oversized limit behaves like the max, not like a rejection.
  const huge = buildCatalog(REGISTRY, POLICIES, { limit: 10_000 });
  assert.equal(huge.toolkits.length, 5);
});

// ---- query parsing -------------------------------------------------------

test("parseCatalogQuery extracts and normalizes route params", () => {
  const params = new URLSearchParams(
    "search=%20git%20&category=engineering&cursor=gmail&limit=7&includeBlocked=true",
  );
  assert.deepEqual(parseCatalogQuery(params), {
    search: "git",
    category: "engineering",
    cursor: "gmail",
    limit: 7,
    includeBlocked: true,
  });
});

test("parseCatalogQuery ignores empty and malformed params", () => {
  const params = new URLSearchParams("search=&limit=abc&includeBlocked=yes");
  assert.deepEqual(parseCatalogQuery(params), {});
});

// ---- metadata cache ------------------------------------------------------

function metadataFor(slug: string, logoUrl: string): PublicToolkitMetadata {
  return {
    slug,
    name: slug,
    logoUrl,
    categories: ["dev"],
    requiresConnection: true,
    managedAuth: true,
  };
}

class FakeSource implements ToolkitMetadataSource {
  calls = 0;
  failing = false;
  logo = "https://logos.example/github-v1.png";

  async fetchToolkitMetadata(
    slugs: readonly string[],
  ): Promise<ReadonlyMap<string, PublicToolkitMetadata>> {
    this.calls += 1;
    if (this.failing) throw new Error("composio unreachable");
    return new Map(slugs.map((slug) => [slug, metadataFor(slug, this.logo)]));
  }
}

test("cache serves fresh entries without refetching, refetches after TTL", async () => {
  const source = new FakeSource();
  let clock = 1_000_000;
  const cache = createToolkitMetadataCache(source, ["github"], {
    now: () => clock,
  });

  const first = await cache.get();
  assert.equal(first.degraded, false);
  assert.equal(first.metadata.get("github")?.logoUrl, source.logo);
  assert.equal(source.calls, 1);

  // Just under the TTL: still cached.
  clock += TOOLKIT_METADATA_TTL_MS - 1;
  await cache.get();
  assert.equal(source.calls, 1);

  // Crossing the TTL boundary triggers exactly one refetch.
  clock += 1;
  source.logo = "https://logos.example/github-v2.png";
  const refreshed = await cache.get();
  assert.equal(source.calls, 2);
  assert.equal(refreshed.metadata.get("github")?.logoUrl, source.logo);
});

test("cache honors an injected ttlMs", async () => {
  const source = new FakeSource();
  let clock = 0;
  const cache = createToolkitMetadataCache(source, ["github"], {
    ttlMs: 100,
    now: () => clock,
  });
  await cache.get();
  clock = 99;
  await cache.get();
  assert.equal(source.calls, 1);
  clock = 100;
  await cache.get();
  assert.equal(source.calls, 2);
});

test("cache degrades to empty metadata when the source throws cold", async () => {
  const source = new FakeSource();
  source.failing = true;
  const cache = createToolkitMetadataCache(source, ["github"], { now: () => 0 });
  const result = await cache.get();
  assert.equal(result.degraded, true);
  assert.equal(result.metadata.size, 0);
});

test("cache serves stale metadata with degraded=true when a refresh fails", async () => {
  const source = new FakeSource();
  let clock = 0;
  const cache = createToolkitMetadataCache(source, ["github"], {
    ttlMs: 100,
    now: () => clock,
  });
  await cache.get(); // warm
  clock = 500; // expired
  source.failing = true;
  const result = await cache.get();
  assert.equal(result.degraded, true);
  assert.equal(result.metadata.get("github")?.logoUrl, source.logo);
});

test("enrichableToolkitSlugs excludes blocked registry entries", () => {
  assert.deepEqual(enrichableToolkitSlugs(REGISTRY), [
    "github",
    "gmail",
    "linear",
    "notion",
    "slack",
  ]);
});

// ---- metadata source over the transport ----------------------------------

/** Replays canned per-path responses — GET /toolkits/{slug} (verified
 *  2026-08-26: the list endpoint has no slug filter, so the source fetches
 *  each slug individually). */
class FakeTransport implements ComposioTransport {
  requests: ComposioTransportRequest[] = [];
  responses = new Map<string, { status: number; json: unknown }>();
  fallback: { status: number; json: unknown } = { status: 404, json: null };

  async request(req: ComposioTransportRequest) {
    this.requests.push(req);
    return this.responses.get(req.path) ?? this.fallback;
  }
}

test("metadata source fetches each requested slug and parses the live shape", async () => {
  const transport = new FakeTransport();
  transport.responses.set("/toolkits/github", {
    status: 200,
    json: {
      slug: "github",
      name: "GitHub",
      // Live per-slug shape: no `no_auth`/`auth_schemes` — the mode is stated
      // inside auth_config_details, and logo + categories live under meta.
      composio_managed_auth_schemes: ["OAUTH2"],
      auth_config_details: [{ name: "GitHub", mode: "OAUTH2" }],
      meta: {
        logo: "https://logos.example/gh.png",
        categories: [{ name: "Developer Tools", slug: "developer-tools" }],
      },
    },
  });
  // linear 404s (e.g. an unknown slug) — omitted, not fatal.
  const source = createComposioToolkitMetadataSource(transport);
  const metadata = await source.fetchToolkitMetadata(["github", "linear"]);
  assert.equal(metadata.size, 1);
  assert.deepEqual(metadata.get("github"), {
    slug: "github",
    name: "GitHub",
    logoUrl: "https://logos.example/gh.png",
    categories: ["Developer Tools"],
    requiresConnection: true,
    managedAuth: true,
  });
  assert.deepEqual(
    transport.requests.map((req) => [req.method, req.path]),
    [
      ["GET", "/toolkits/github"],
      ["GET", "/toolkits/linear"],
    ],
  );
});

// ---- auth support: the NO_AUTH apps -------------------------------------
//
// ~32 of Composio's toolkits authenticate as NO_AUTH — Instacart, Hacker News,
// Yelp, SeatGeek and the MCP-backed ones. They have no provider app and no key,
// so a connect flow has nothing to do. The registry used to assume every
// unreviewed toolkit was connectable, which is how clicking "Add account" on
// Instacart produced a failure on an app that was already usable.

test("the listing endpoint's NO_AUTH flags reach the registry", async () => {
  const transport = new FakeTransport();
  transport.responses.set("/toolkits", {
    status: 200,
    json: {
      items: [
        {
          slug: "instacart",
          name: "Instacart",
          auth_schemes: ["NO_AUTH"],
          composio_managed_auth_schemes: [],
          no_auth: true,
          meta: { categories: [{ name: "ecommerce", slug: "ecommerce" }] },
        },
        {
          slug: "gmail",
          name: "Gmail",
          auth_schemes: ["OAUTH2"],
          composio_managed_auth_schemes: ["OAUTH2"],
          no_auth: false,
          meta: { categories: [] },
        },
        {
          // Composio hosts no app for this one: connectable, but with a key
          // the owner supplies. managedAuth must not be assumed true.
          slug: "smartlead",
          name: "Smartlead",
          auth_schemes: ["API_KEY"],
          composio_managed_auth_schemes: [],
          no_auth: false,
          meta: { categories: [] },
        },
      ],
    },
  });

  const remote = await fetchAllComposioToolkits(transport);
  assert.deepEqual(
    remote.map((entry) => [entry.slug, entry.requiresConnection, entry.managedAuth]),
    [
      ["instacart", false, false],
      ["gmail", true, true],
      ["smartlead", true, false],
    ],
  );

  const registry = registryFromRemoteToolkits(remote, []);
  const instacart = registry.find((entry) => entry.slug === "instacart");
  assert.equal(instacart?.capabilities.requiresConnection, false);
  // No accounts to have two of.
  assert.equal(instacart?.capabilities.multiAccount, false);
  const smartlead = registry.find((entry) => entry.slug === "smartlead");
  assert.equal(smartlead?.capabilities.requiresConnection, true);
  assert.equal(smartlead?.capabilities.managedAuth, false);
});

test("a toolkit row with no auth fields at all is treated as connectable", async () => {
  // Unknown shape (an API change, a trimmed row): claiming "no connection
  // needed" would strand an app that does need one, so the default is the
  // recoverable direction.
  const transport = new FakeTransport();
  transport.responses.set("/toolkits", {
    status: 200,
    json: { items: [{ slug: "mystery", name: "Mystery", meta: {} }] },
  });
  const [entry] = await fetchAllComposioToolkits(transport);
  assert.equal(entry.requiresConnection, true);
  assert.equal(entry.managedAuth, false);
});

test("curated toolkits keep their reviewed capabilities over the remote row", () => {
  const registry = registryFromRemoteToolkits(
    [
      {
        slug: "github",
        name: "GitHub",
        logoUrl: null,
        categories: ["dev"],
        requiresConnection: false,
        managedAuth: false,
      },
    ],
    REVIEWED_TOOLKITS,
  );
  const github = registry.find((entry) => entry.slug === "github");
  assert.equal(github?.reviewState, "pilot");
  assert.equal(github?.capabilities.requiresConnection, true);
});

test("metadata source throws on non-2xx (other than 404) so the cache can degrade", async () => {
  const transport = new FakeTransport();
  transport.fallback = { status: 503, json: null };
  const source = createComposioToolkitMetadataSource(transport);
  await assert.rejects(source.fetchToolkitMetadata(["github"]), /503/);
});

// ---- route-facing response assembly --------------------------------------

test("buildCatalogResponse enriches non-blocked rows with cached logos", async () => {
  const source = new FakeSource();
  const cache = createToolkitMetadataCache(source, enrichableToolkitSlugs(REGISTRY), {
    now: () => 0,
  });
  const response = await buildCatalogResponse(
    { includeBlocked: true, limit: 10 },
    { metadata: cache, registry: REGISTRY, policyCatalog: POLICIES },
  );
  assert.equal(response.degraded, undefined);
  const github = response.toolkits.find((entry) => entry.slug === "github");
  assert.equal(github?.logoUrl, source.logo);
  // Blocked rows stay identity-only even when metadata exists.
  const blocked = response.toolkits.find((entry) => entry.slug === "torrenttracker");
  assert.equal(blocked?.logoUrl, undefined);
  assert.equal(blocked?.policySummary, undefined);
});

test("buildCatalogResponse serves the reviewed registry when Composio is down", async () => {
  const source = new FakeSource();
  source.failing = true;
  const cache = createToolkitMetadataCache(source, enrichableToolkitSlugs(REGISTRY), {
    now: () => 0,
  });
  const response = await buildCatalogResponse(
    {},
    { metadata: cache, registry: REGISTRY, policyCatalog: POLICIES },
  );
  assert.equal(response.degraded, true);
  // The full reviewed listing still serves — just without enrichment.
  assert.deepEqual(
    response.toolkits.map((entry) => entry.slug),
    ["github", "gmail", "linear", "notion", "slack"],
  );
  for (const entry of response.toolkits) {
    assert.equal(entry.logoUrl, undefined);
    assert.ok(entry.policySummary); // local policy badges are unaffected
  }
});

test("buildCatalogResponse propagates nextCursor and default limit", async () => {
  const manyToolkits = Array.from({ length: CATALOG_DEFAULT_LIMIT + 3 }, (_, i) =>
    toolkit(`toolkit${String(i).padStart(2, "0")}`),
  );
  const source = new FakeSource();
  const cache = createToolkitMetadataCache(source, [], { now: () => 0 });
  const response = await buildCatalogResponse(
    {},
    { metadata: cache, registry: manyToolkits, policyCatalog: [] },
  );
  assert.equal(response.toolkits.length, CATALOG_DEFAULT_LIMIT);
  assert.ok(response.nextCursor?.endsWith(String(response.toolkits.at(-1)?.slug)));
  assert.equal(response.totalMatching, CATALOG_DEFAULT_LIMIT + 3);
});

// ---- The 1,412-toolkit regression ---------------------------------------
//
// Opening the registry from 7 curated toolkits to the whole Composio catalog
// broke Discover in a way no existing test caught: ordering by slug alone put
// gmail 541st, github 534th, linkedin 737th and slack 1153rd, while the client
// fetched only the first 300 rows. Every app anyone actually wanted was past
// the cutoff, so search found nothing and the tab showed 300 alphabetically
// early apps instead.

/** The shape of the real registry: a few reviewed, then ~1,400 unreviewed. */
function hugeRegistry() {
  const bulk = Array.from({ length: 1_400 }, (_, i) => ({
    ...toolkit(`bulk${String(i).padStart(4, "0")}`),
    reviewState: "unreviewed" as const,
  }));
  return [...REGISTRY, ...bulk];
}

test("reviewed toolkits come first, ahead of 1,400 alphabetically-earlier ones", () => {
  const page = buildCatalog(hugeRegistry(), POLICIES, { limit: 10 });
  assert.deepEqual(
    page.toolkits.map((entry) => entry.slug).slice(0, 5),
    ["github", "gmail", "linear", "notion", "slack"],
  );
});

test("search reaches a toolkit far past the first pages", () => {
  // linkedin sorts 737th of 1,412 — unreachable by paging a few pages in.
  const registry = [
    ...hugeRegistry(),
    { ...toolkit("linkedin"), reviewState: "unreviewed" as const },
  ];
  const page = buildCatalog(registry, POLICIES, { search: "linkedin", limit: 20 });
  assert.deepEqual(page.toolkits.map((entry) => entry.slug), ["linkedin"]);
  assert.equal(page.totalMatching, 1);
});

test("search matches on name as well as slug", () => {
  const registry = [
    ...hugeRegistry(),
    { ...toolkit("linkedin"), name: "LinkedIn", reviewState: "unreviewed" as const },
  ];
  const page = buildCatalog(registry, POLICIES, { search: "linked", limit: 20 });
  assert.ok(page.toolkits.some((entry) => entry.slug === "linkedin"));
});

test("totalMatching reports the whole listing, not just the page", () => {
  const page = buildCatalog(hugeRegistry(), POLICIES, { limit: 20 });
  assert.equal(page.toolkits.length, 20);
  assert.equal(page.totalMatching, 1_405);
});

test("every toolkit is reachable by paging to the end, none repeated", () => {
  const registry = hugeRegistry();
  const seen: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 200; page += 1) {
    const result = buildCatalog(registry, POLICIES, { limit: 50, ...(cursor ? { cursor } : {}) });
    seen.push(...result.toolkits.map((entry) => entry.slug));
    if (result.nextCursor === undefined) break;
    cursor = result.nextCursor;
  }
  // Blocked toolkits are a reviewed refusal and stay hidden unless asked for,
  // so the reachable listing is every non-blocked entry — exactly once each.
  const visible = registry.filter((entry) => entry.reviewState !== "blocked").length;
  assert.equal(seen.length, visible);
  assert.equal(new Set(seen).size, visible);
});

// ---- Toolkit display names ----------------------------------------------

test("prefers the loaded catalog's own name for a toolkit", () => {
  assert.equal(
    toolkitDisplayName("gmail", [{ name: "Gmail", slug: "gmail" }]),
    "Gmail",
  );
});

test("names common toolkits correctly before the catalog loads", () => {
  // A connected account renders before the 1400-toolkit catalog arrives, so
  // this is what the owner actually reads on a cold page.
  assert.equal(toolkitDisplayName("googlecalendar"), "Google Calendar");
  assert.equal(toolkitDisplayName("linkedin"), "LinkedIn");
  assert.equal(toolkitDisplayName("googledrive"), "Google Drive");
});

test("humanizes an unknown slug instead of showing raw machine text", () => {
  assert.equal(toolkitDisplayName("gmail"), "Gmail");
  assert.equal(toolkitDisplayName("hacker_news"), "Hacker News");
  assert.equal(toolkitDisplayName("some-new-app"), "Some New App");
});

test("a slug missing from the catalog still falls back rather than blanking", () => {
  assert.equal(
    toolkitDisplayName("notion", [{ name: "Gmail", slug: "gmail" }]),
    "Notion",
  );
});
