import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { getTaskRuntimes } from "@/lib/hermes/kanban";
import { previewMode } from "@/lib/hermes/preview";
import { waitForBoardChange } from "@/lib/hermes/worker-bridge";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** One stream lives this long, then the client reconnects; keeps a dead
 *  tab from holding a worker long-poll forever. */
const STREAM_LIFETIME_MS = 10 * 60 * 1000;
const KEEPALIVE_MS = 20_000;
/** Pause between long-polls when the worker is unreachable. */
const RETRY_MS = 5_000;

/**
 * Live board changes as server-sent events. The browser opens this once per
 * tab; the route long-polls the worker for each runtime the person can see
 * and emits `change` with the runtime and its new version whenever the
 * worker's board moved. The client then re-reads /api/tasks. No task content
 * travels here: it is a doorbell, not a feed.
 */
export async function GET(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    const boardScope = new URL(request.url).searchParams.get("board") ?? "default";
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(boardScope)) return NextResponse.json({ error: "Invalid board." }, { status: 400 });
    if (previewMode) {
      return NextResponse.json({ error: "No live stream in preview." }, { status: 404 });
    }
    const runtimes = await getTaskRuntimes(identity);
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const abort = new AbortController();
        let closed = false;
        const close = () => {
          if (closed) return;
          closed = true;
          abort.abort();
          clearInterval(keepalive);
          clearTimeout(lifetime);
          try { controller.close(); } catch { /* already closed */ }
        };
        const send = (event: string, payload: unknown) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`));
          } catch {
            close();
          }
        };
        const keepalive = setInterval(() => {
          if (closed) return;
          try { controller.enqueue(encoder.encode(": keepalive\n\n")); } catch { close(); }
        }, KEEPALIVE_MS);
        const lifetime = setTimeout(() => { send("end", { reason: "lifetime" }); close(); }, STREAM_LIFETIME_MS);
        request.signal.addEventListener("abort", close);

        send("hello", { board: boardScope, runtimes: runtimes.map((entry) => entry.runtimeId) });
        // One long-poll loop per runtime; each resumes from the version it
        // last saw, so a change that lands mid-request is never missed.
        for (const entry of runtimes) {
          void (async () => {
            let since = 0;
            while (!closed) {
              const result = await waitForBoardChange(entry.runtimeId, since, abort.signal, boardScope);
              if (closed) break;
              if (!result) {
                send("unreachable", { board: boardScope, runtimeId: entry.runtimeId });
                await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
                continue;
              }
              if (result.version !== since) {
                since = result.version;
                send("change", { board: boardScope, runtimeId: entry.runtimeId, version: result.version });
              }
            }
          })();
        }
      },
    });
    return new Response(stream, {
      headers: {
        "Cache-Control": "private, no-cache, no-store",
        "Content-Type": "text/event-stream; charset=utf-8",
        "X-Accel-Buffering": "no",
      },
      status: 200,
    });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "The board stream is not available." }, { status: 502 });
  }
}
