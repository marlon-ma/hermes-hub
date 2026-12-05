import { NextResponse } from "next/server";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import { getPersonalComposioConfig } from "@/lib/composio/config";
import {
  buildCatalogResponse,
  createComposioToolkitMetadataSource,
  createToolkitMetadataCache,
  enrichableToolkitSlugs,
  fetchAllComposioToolkits,
  parseCatalogQuery,
  registryFromRemoteToolkits,
  type ReviewedToolkit,
  type ToolkitMetadataLookup,
} from "@/lib/composio/catalog";
import { createComposioTransport } from "@/lib/composio/transport";

export const runtime = "nodejs";

// Globally-keyed 15-minute cache of PUBLIC toolkit metadata (name/logo).
// Public data, no user scoping, no credentials — the cache never sees the
// caller. Process-local by design: each server instance warms its own.
let metadataCache: ToolkitMetadataLookup | null = null;

// The full toolkit registry, refreshed on the same 15-minute cadence as the
// metadata cache. Public catalog data, no user scoping. Kept separate because
// it comes from the paged LIST endpoint rather than per-slug fetches.
let registryCache: { at: number; registry: readonly ReviewedToolkit[] } | null = null;
const REGISTRY_TTL_MS = 15 * 60 * 1000;

/**
 * Every Composio toolkit, curated ones first. Best effort: if the listing call
 * fails we fall back to the reviewed registry rather than failing the page, so
 * Discover degrades to the curated set instead of going blank.
 */
async function getRegistry(config: {
  apiKey: string;
  baseUrl: string;
}): Promise<readonly ReviewedToolkit[] | undefined> {
  const now = Date.now();
  if (registryCache !== null && now - registryCache.at < REGISTRY_TTL_MS) {
    return registryCache.registry;
  }
  try {
    const transport = createComposioTransport({
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
    });
    const remote = await fetchAllComposioToolkits(transport);
    const registry = registryFromRemoteToolkits(remote);
    registryCache = { at: now, registry };
    return registry;
  } catch {
    return registryCache?.registry;
  }
}

function getMetadataCache(config: { apiKey: string; baseUrl: string }): ToolkitMetadataLookup {
  if (metadataCache === null) {
    const transport = createComposioTransport({
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
    });
    metadataCache = createToolkitMetadataCache(
      createComposioToolkitMetadataSource(transport),
      enrichableToolkitSlugs(),
    );
  }
  return metadataCache;
}

/**
 * The curated toolkit catalog: Hermes' reviewed registry with policy badge
 * counts and best-effort public enrichment. Authenticated (the catalog is
 * not secret, but it is not anonymous either), 404 while the feature flag is
 * off, and fully functional with degraded=true when Composio is unreachable.
 * The response never lists a toolkit outside the review registry.
 */
export async function GET(request: Request) {
  try {
    await requireDashboardIdentity();

    const config = getPersonalComposioConfig();
    if (!config.enabled) {
      return NextResponse.json({ error: "Not found." }, { status: 404 });
    }

    const opts = parseCatalogQuery(new URL(request.url).searchParams);
    const registry = await getRegistry(config);
    const response = await buildCatalogResponse(opts, {
      metadata: getMetadataCache(config),
      ...(registry === undefined ? {} : { registry }),
    });
    return NextResponse.json(response);
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json(
      { error: "The app catalog is unavailable right now." },
      { status: 502 },
    );
  }
}
