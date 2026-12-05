// Synthetic responses through the deployed Hermes wrapper and Next writer.
// Used only by check-caddy-sse.py on an isolated loopback listener.
const http = require("node:http");
const { createRequire } = require("node:module");
const { pathToFileURL } = require("node:url");

const [release, port] = process.argv.slice(2);
const requireHub = createRequire(`${release}/package.json`);
const compression = requireHub("next/dist/compiled/compression");
const { pipeToNodeResponse } = requireHub("next/dist/server/pipe-readable");

async function main() {
  const { wrapTrackedRuntimeStream } = await import(
    pathToFileURL(`${release}/lib/hermes/chat-command.ts`)
  );
  const encoder = new TextEncoder();
  http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const started = Date.now();
    res.setHeader("X-Repro-Upstream-Accept-Encoding", req.headers["accept-encoding"] || "");
    res.setHeader("Cache-Control", "private, no-cache, no-store" +
      (url.searchParams.has("no_transform") ? ", no-transform" : ""));
    if (url.searchParams.has("ordinary")) {
      res.setHeader("Content-Type", "application/json");
      // Deliberately no Next compression here, to prove normal Caddy encoding.
      res.end(JSON.stringify({ marker: "normal-response", padding: "x".repeat(4096) }));
      return;
    }
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("X-Accel-Buffering", "no");
    compression()(req, res, () => {
      const body = new ReadableStream({
        async start(controller) {
          for (let frame = 1; frame <= 3; frame++) {
            controller.enqueue(encoder.encode("event: message\ndata: " + JSON.stringify({
              frame,
              sent_ms: Date.now() - started,
              // Cross Caddy's 512-byte first-write compression threshold.
              padding: "x".repeat(900),
            }) + "\n\n"));
            await new Promise(resolve => setTimeout(resolve, 1000));
          }
          controller.close();
        },
      });
      pipeToNodeResponse(wrapTrackedRuntimeStream(body, () => {}), res)
        .catch(error => { console.error(error); res.destroy(error); });
    });
  }).listen(Number(port), "127.0.0.1");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
