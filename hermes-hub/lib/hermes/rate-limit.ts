import "server-only";

// The implementation lives in ./edge-guards (server-only-free so the pure
// logic stays unit-testable under `node --test`). This barrel re-exports it
// with the `server-only` guard intact, so every runtime importer of
// "@/lib/hermes/rate-limit" — and the proxy — keeps that protection.
export { crossOriginBlocked, originGuardBlocks, rateLimit } from "./edge-guards";
