// Base-path shim for hub embedding.
//
// When Claw3D is served under a URL prefix (NEXT_PUBLIC_BASE_PATH, e.g.
// "/office3d" behind the hub's Caddy), Next's `basePath` rewrites routes and
// build assets — but NOT runtime string literals. Claw3D has ~37 hardcoded
// fetch("/api/...") call sites, three.js GLTF loads of /office-assets/* models
// (fetch-based), and Phaser XHR asset loads. Rather than editing 40 call sites
// (and re-editing them on every upstream refresh), this module monkeypatches
// window.fetch and XMLHttpRequest.prototype.open once, prefixing same-origin
// absolute paths under /api/ or /office-assets/ with the base path.
//
// Imported for its side effect as the first import in src/app/layout.tsx;
// it must no-op on the server (layout.tsx is a server component).

// NEXT_PUBLIC_* is inlined at build time, so this is a compile-time constant.
const BASE = process.env.NEXT_PUBLIC_BASE_PATH || "";

const needsPrefix = (path: string): boolean =>
  (path.startsWith("/api/") || path.startsWith("/office-assets/")) &&
  !path.startsWith(`${BASE}/`);

const prefixPath = (path: string): string => (needsPrefix(path) ? `${BASE}${path}` : path);

if (typeof window !== "undefined" && BASE) {
  try {
    const originalFetch = window.fetch.bind(window);
    window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      try {
        if (typeof input === "string") {
          return originalFetch(prefixPath(input), init);
        }
        if (input instanceof URL && input.origin === window.location.origin) {
          const rewritten = prefixPath(input.pathname);
          if (rewritten !== input.pathname) {
            const next = new URL(input.href);
            next.pathname = rewritten;
            return originalFetch(next, init);
          }
        }
        // Request objects have to be rewritten too: three.js FileLoader (every
        // GLTF model load) calls fetch(new Request(url, ...)), so skipping this
        // shape left /office-assets/**.glb 404ing under the base path while the
        // string and URL shapes worked. `new Request(url, req)` carries method,
        // headers, credentials, mode and body over from the original.
        if (input instanceof Request) {
          const current = new URL(input.url);
          if (current.origin === window.location.origin) {
            const rewritten = prefixPath(current.pathname);
            if (rewritten !== current.pathname) {
              current.pathname = rewritten;
              return originalFetch(new Request(current.href, input), init);
            }
          }
        }
      } catch {
        // Fall through to the unmodified call on any rewrite failure.
      }
      return originalFetch(input, init);
    }) as typeof window.fetch;

    const originalOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function open(
      this: XMLHttpRequest,
      method: string,
      url: string | URL,
      ...rest: [boolean?, (string | null)?, (string | null)?]
    ) {
      try {
        if (typeof url === "string") {
          url = prefixPath(url);
        } else if (url instanceof URL && url.origin === window.location.origin) {
          const rewritten = prefixPath(url.pathname);
          if (rewritten !== url.pathname) {
            const next = new URL(url.href);
            next.pathname = rewritten;
            url = next;
          }
        }
      } catch {
        // Fall through with the original URL.
      }
      return originalOpen.call(this, method, url, ...(rest as [boolean]));
    } as typeof XMLHttpRequest.prototype.open;
  } catch {
    // If installation fails, requests fall back to unprefixed paths.
  }
}

export {};
