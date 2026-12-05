# Hub chat streaming through Caddy

Replace the unconditional `encode zstd gzip` in the Hub site block with
[hermes-streaming-encode.caddy](hermes-streaming-encode.caddy). It excludes only
`/api/hermes/chat`, the POST SSE response (including replay). Chat command
reconciliation under `/api/hermes/chat/*` and browser session `/events` currently
return JSON; they retain compression. Keep `reverse_proxy`'s `flush_interval -1`.

## Why the exclusion is necessary

On the deployed Caddy 2.6.2,
[`responseWriter.Flush`](https://github.com/caddyserver/caddy/blob/v2.6.2/modules/caddyhttp/encode/encode.go#L181-L192)
flushes the underlying HTTP writer without flushing the encoder. The same
version's encoding initialization does not check response `no-transform`.
An initial write larger than its 512-byte threshold can activate zstd, which
buffers small subsequent SSE updates. A smaller initial write can bypass
encoding, explaining why a tiny synthetic stream can miss this regression.

An isolated instance of the exact deployed binary, using the deployed Hermes
stream wrapper and Next response writer, reproduced three events sent at
0/1/2 seconds arriving together at EOF around 3 seconds. Adding `no-transform`
alone still buffered. The exact-path exclusion delivered them at 49/1048/2049 ms
without Caddy encoding. Ordinary adjacent JSON responses still used zstd/gzip.
Next's existing gzip writer, when negotiated upstream, also delivered each
event promptly; this change only bypasses the Caddy encoder for chat.

### Shared test deployment evidence, 2026-09-08

Before the exclusion, the actual public chat run started at 23:05:14 UTC.
The browser's complete CDP capture reported HTTP 200, `text/event-stream`,
`Content-Encoding: zstd`, `Cache-Control: private, no-cache, no-store`, and
`X-Accel-Buffering: no`. Runtime tools were already active while the UI remained
at Starting. Relative to `Network.responseReceived`, the first
`Network.dataReceived` arrived only at **96.130 seconds** (65,536 bytes), followed
by 65,536 bytes at 96.142 seconds and 9,632 bytes at 106.551 seconds. This was an
actual Agent request observed by the coordinating task, with no capture
truncation; it corroborates the isolated encoder-buffering reproduction above.
CDP body-chunk boundaries do not identify individual SSE frames or tool events.

The coordinating task then applied the exact-path exclusion with the guarded
script. Independent read-only post-activation checks confirmed:

- The persisted receipt reports activation without rollback.
- The live file and loaded Caddy config match the prepared candidate hashes.
- The sole encoding handler remains scoped to `hermes-test.example.com`,
  with only exact `/api/hermes/chat` excluded.
- Caddy PID 845 and Hub PID 4134028 are unchanged; public login returns HTTP 200.

The loaded configuration SHA-256 is
`41d20b49cda18ac85510e29caa467331c7b6f4f7b5746fc4b73a2d090b551bbf`.
The private deployment control directory is
`/home/hermes/browser-repair-candidate-20260908T214252/caddy-streaming-20260908T233400`;
it preserves the original config, candidate/diff, activation receipt, independent
verification, and full red/green transport reports. This verifies the proxy
rollout. Fresh public Agent chunk timing and visible progress after the change
remain a separate acceptance check.

## Regression verification

Run on a host with Caddy, Node >=22.18, curl built with zstd support, and an
installed Hub dependency tree:

```bash
python3 deploy/verification/check-caddy-sse.py \
  --hub-dir /home/hermes/hermes-hub-test/current \
  --node /home/hermes/.hermes/node/bin/node
python3 -B -m unittest discover -s deploy/verification \
  -p 'test_caddy_streaming_activation.py' -v
```

The HTTP regression starts synthetic upstream and Caddy processes on ephemeral
loopback ports, with the admin endpoint and config persistence disabled. It
uses no credentials, never calls an Agent, and stops its own processes. Thirteen
cases verify incremental frames for zstd/gzip/identity/browser offers and
preserved compression on adjacent paths. Timings and response headers are
saved in the reported private output directory. `--baseline` deliberately
restores the old unconditional encoder in the isolated test and exits 1 for
the reproduced Caddy 2.6.2 regression.

The synthetic stream verifies transport behavior; it does not certify the
timing of a real Agent's upstream emission or the frontend rendering of it.
After rollout, correlate actual public chat response headers/chunks with tool
timestamps and visible progress during the normal Agent acceptance run.

## Guarded rollout

On the deployment host, prepare a new unique control directory:

```bash
python3 deploy/caddy/apply-streaming-encode.py prepare \
  --control /path/to/new-control-directory
```

Preparation checks that the currently loaded Caddy configuration equals the
adapted file, refuses ambiguous/already-applied directives, stores private
backup/candidate/manifest/diff/script copies, and validates the candidate.
Review `candidate.diff` and `manifest.json` before applying. The only source
change is replacing the unconditional encoder with the exact-path matcher.

To apply, pipe a freshly queried JSON activity snapshot to the copied script:

```bash
python3 /path/to/control/apply-streaming-encode.py apply \
  --control /path/to/control < /path/to/fresh-activity.json
```

The activity JSON must contain the actual query timestamp and integer zero
counts for active `runtime_jobs` and `runtime_chat_commands`; it expires after
20 seconds. Obtain these from the existing read-only release activity query,
never from a hand-written zero fixture.

Apply rechecks disk/loaded configuration hashes, ownership, permissions, script
hash and Caddy version; atomically replaces the file; then uses `caddy reload`
without restarting Caddy or Hub. It verifies the loaded configuration, unchanged
service PIDs, and public login HTTP 200. Failure or interruption restores the
exact original bytes/metadata and reloads them. `activation-result.json` records
the failed stage and rollback outcome. Exclusive receipts prevent reapplying a
control directory. Keep the original control directory for rollback evidence.

## Live-view ticket log redaction

The owner-preview diagnosis found that the Hub's access logger retained the
short-lived ticket in redirect `Location` response headers. The viewer gateway
and nginx already disable access logging. The test Hub's additional log fields
are in [hermes-liveview-log-fields.caddy](hermes-liveview-log-fields.caddy): remove
`ticket` from logged request queries, preserve the existing `hubToken` removal,
and remove the query only from this deployment's configured viewer `/connect`
redirect. Ordinary redirects and other destinations remain unchanged.

In Caddy 2.6.2, the
[`query` filter](https://github.com/caddyserver/caddy/blob/v2.6.2/modules/logging/filters.go#L347-L375)
operates on string fields, while response headers are arrays. Its
[`regexp` filter](https://github.com/caddyserver/caddy/blob/v2.6.2/modules/logging/filters.go#L546-L556)
handles each array entry, so it is used for `resp_headers>Location`.
This affects log encoding only; it preserves the actual network redirect.

```bash
python3 deploy/verification/check-caddy-view-log-redaction.py
python3 deploy/caddy/apply-streaming-encode.py prepare \
  --change liveview-log-redaction --control /path/to/new-control-directory
```

The isolated regression uses synthetic tickets and tests request query removal,
multiple Location header values, unchanged network redirects, retained ordinary
and other-origin redirects, and preserved status/duration/path fields. Its
baseline fails because tickets appear in logs; the new policy passes all four
cases on Caddy 2.6.2. It creates no actual viewer grant or browser session.

The same guarded apply procedure above activates the prepared log-only candidate.
Preparation additionally requires identical adapted application configuration,
which preserves every route, host scope and the exact-chat compression fix.
Reload compares service PIDs immediately before and after the operation, allowing
a separately reviewed Hub release to activate after log preparation. Historical
logs are preserved; this changes future log entries only.

The shared test rollout activated at 2026-09-08 23:34:53 UTC. Independent checks
confirmed the live file and loaded configuration match the reviewed candidate,
all application routes and encoder settings are unchanged, and the affected
logger belongs only to `hermes-test.example.com`. Caddy PID 845 and Hub PID 91458
remained unchanged. All four actual owner-preview redirects logged after
activation retained HTTP 303 while their logged Location values contained no
query. The accepted loaded configuration SHA-256 is
`04e9ebea793f0c683f937d57c5160afbd20ad15398016a6a96f53a50d7450e29`.
