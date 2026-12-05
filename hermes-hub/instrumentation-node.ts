/**
 * Node-runtime-only half of instrumentation.ts, loaded via dynamic import
 * behind the NEXT_RUNTIME === "nodejs" guard (the documented pattern —
 * node_modules/next/dist/docs/01-app/02-guides/instrumentation.md). Keeping
 * `process.on` out of instrumentation.ts stops Turbopack's edge bundle from
 * flagging an unsupported Node API.
 */
import { captureServerException } from "@/lib/observability/sentry-server";

// Catch what onRequestError cannot: rejections outside the request cycle.
process.on("unhandledRejection", (reason) => {
  void captureServerException(reason, { tags: { origin: "unhandledRejection" } });
});
