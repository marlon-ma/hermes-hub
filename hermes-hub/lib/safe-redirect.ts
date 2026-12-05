/**
 * Resolve a caller-supplied `next` parameter to a safe, same-origin path.
 *
 * The naive `value.startsWith("/") && !value.startsWith("//")` guard is not
 * enough: the WHATWG URL parser treats a backslash as a forward slash for
 * special schemes, so `new URL("/\\evil.com", origin)` resolves to
 * `https://evil.com/`. A crafted sign-in link (`?next=/\evil.com`) would then
 * bounce a freshly-authenticated employee to a phishing origin at the exact
 * moment their guard is lowest.
 *
 * We resolve the candidate against our own origin and only accept it when the
 * resolved origin matches. The returned value is always a relative
 * path+search+hash, never absolute, so it cannot carry a cross-origin target.
 */
export function safeNextPath(value: string | null | undefined, appOrigin: string, fallback = "/home"): string {
  if (!value) return fallback;
  // Reject control characters, spaces, and backslashes: no legitimate internal
  // path contains them, and the backslash is the parser-confusion vector above.
  if (/[\x00-\x20\x7f\\]/.test(value)) return fallback;
  if (!value.startsWith("/") || value.startsWith("//")) return fallback;
  try {
    const resolved = new URL(value, appOrigin);
    if (resolved.origin !== new URL(appOrigin).origin) return fallback;
    return `${resolved.pathname}${resolved.search}${resolved.hash}`;
  } catch {
    return fallback;
  }
}
