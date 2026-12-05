# Browser owner preview authorization

## Reproduced failure

For managed session `33333334-3333-4333-8333-000000000004` on 2026-09-08,
the existing test Hub access log records:

| UTC | Request | Status |
| --- | --- | --- |
| 23:07:23.883 | GET owner session `/live-view` | 303 |
| 23:07:24.966 | POST `/api/browser/live-view/authorize` | 403 |
| 23:10:06.853 | GET owner session `/live-view` | 303 |
| 23:10:07.449 | POST `/api/browser/live-view/authorize` | 403 |

Both historical redirect tickets were checked only in memory: signatures,
subject shapes, session ID, version, nonce and 60-second issuance windows were
valid. No ticket, query string or cookie was printed, and no new viewer grant
was issued. The live Hub/gateway secret and public-origin settings matched;
the owner had one active organization membership. Cancellation was requested
at 23:10:22.888, after both rejected previews, and expiry was 23:20:24 UTC.

The same read-only Supabase JS queries as the authorize route, using the live
Hub process configuration, returned HTTP 403 / PostgreSQL `42501` for both
`browser_sessions` and `memberships`. The configured key is a server `sb_secret`
key. The database's `service_role` has schema usage but no SELECT privilege on
any of the route's required columns. These restrictions are intentional; the
old route incorrectly treated its database permission errors as expired views.

The gateway/nginx have access logging disabled, so a direct `/connect` status
was not independently recorded there. Hub's 303 redirects and subsequent
authorize failures establish a server-side problem in the same windows as the
client's blank view / `ERR_BLOCKED_BY_CLIENT`. They do not establish that this
client-specific error will disappear after the server repair. The configured
viewer CSP permits embedding by the test Hub origin.

## Repair and verification

Migration `20260909002000_browser_live_view_authorization.sql` adds
`authorize_browser_live_view(uuid,uuid,uuid)`: a stable security-definer function
with an empty search path and fully qualified tables. Only `service_role` can
execute it; existing table ACLs and RLS remain unchanged. Its exact owner,
organization and session predicates also require an active membership, a valid
Steel provider session UUID, running/paused/takeover status, and a future expiry.
It returns only the eight session fields used by the existing access/input
guards. Input still requires both current and desired state to be takeover.

The HTTP route retains its server-secret and signed-ticket checks, calls the
scoped RPC, and applies the existing JavaScript guards to the result. Database
faults now return a generic 503; rejected/expired authorization returns 403.

```bash
cd hermes-hub
BROWSER_CONTRACT_PGHOST=/tmp node --test \
  lib/browser-live-view-rpc.test.ts \
  lib/browser-live-view-route.test.ts \
  lib/browser-live-view.test.ts
```

All seven focused tests passed with zero skips. The PostgreSQL test uses an
isolated local database and the actual restricted `service_role`; direct SELECT
fails before and after migration. It covers exact owner/org binding, absent or
inactive membership, expired/cancelled sessions, provider UUID validation,
denied anon/authenticated execution, and takeover parity. Route tests execute
the route with a fixture RPC, covering secret/ticket gates and 503 errors.
TypeScript and scoped ESLint also passed.

The migration was reviewed and applied separately (ledger 140 to 141). Hub
release `20260908T232425Z-liveview-auth-b97af64b` then activated with its normal
public and loopback gates passing. Independent checks using the live restricted
service key confirmed the exact owner RPC succeeds, wrong owner/org and a
cancelled session return no row, and direct table SELECT still fails with 42501.
The actual owner's fresh preview received authorize HTTP 200 and displayed the
correct Airbnb tab title. No client security settings or authorization policies
were bypassed.

Preview rendering exposed a separate provider discovery failure: the first
Steel live-details read reported one page at 23:35:11.123 UTC, then the next read
reported zero at 23:35:11.558. An Agent subsequently observed and operated the
same existing Airbnb page without navigation, so this does not establish that
Chrome closed the page. This downstream issue remains distinct from the repaired
403 authorization path.

## Steel page discovery and preview retention

The pinned Steel 0.5.2 live-details handler calls `getBrowserState()`, which runs
cookie and page-storage extraction concurrently. Both create manual CDP sessions
for the same page. Its Puppeteer 23.6.0 dependency uses a Set of target IDs to
track pending manual attachments: the first completion removes the target ID
while the second attachment is still pending. That second session can be
mistaken for an automatic attachment; detaching it removes the page from
Puppeteer's target registry even though Chrome retains the tab.

The existing pinned-image patch now changes that Set into reference counts in
both executed ESM and CJS modules. Each manual attachment increments once and
decrements in a `finally` block. Automatic attachments leave the count unchanged.
The patch verifies the exact dependency version and source boundary before
writing, and retains the existing profile-directory and awaited-shutdown fixes.
This covers overlapping HTTP calls and other manual CDP callers as well as the
parallel work within one live-details request.

The real-Chromium regression reproduces the old race in five consecutive runs:
the observer reports zero pages while an independent connection retains the
same DOM. The patched dependency preserves the target for concurrent callers,
overlapping sequential readers and failed attachment cleanup. In addition,
`steel-liveview-smoke.mjs` exercises the actual provider API inside a disposable,
network-isolated copy of the deployed image. The old image returns one page on
the first read and zero on the second while the original page still accepts a
button click. The candidate passes 30 assertions for repeated/concurrent reads,
three cast connections, decoded JPEG frames with positive dimensions, sustained
open sockets and subsequent changed frames, retention after disconnect, and
input through the independent CDP client. The unchanged six-session profile
isolation/persistence canary also passes. These fixtures create no external login
and use no Hub key or shared profile volume.

The candidate activated on the shared test host at 2026-09-08 23:54 UTC, using
image `sha256:21c3ca32c6ac7e2d139dcad3b476e0b993e671d8281145d3f867a88bbd26bd34`.
Independent verification confirmed zero restarts, no OOM or rollback, exact
image/configuration matches, unchanged worker/gateway containers and protected
files, unchanged Hub/Caddy PIDs, and retention of the old image for rollback.
Steel's internal health endpoint returned 200; all six loopback/public raw CDP
and provider API probes returned 404. No browser session or viewer grant was
created by these deployment checks.

The cast fixture verifies provider streaming and retention; actual owner UI
preview and takeover/resume still require separate acceptance.
