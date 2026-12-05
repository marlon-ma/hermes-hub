# Hermes Browser Gateway

This stack runs Steel behind an internal Docker network. The Dashboard never receives
Steel's API or CDP endpoint. The Browser Worker claims authorized Supabase sessions,
starts Steel with an isolated `userDataDir`, and forces all browser traffic through a
per-session HTTP CONNECT proxy whose allowlist comes from `agent_browser_policies`.

## Security boundary

- `browser-profiles` is mounted only into Steel, never into Hermes Agent containers.
- The worker receives the server-only Supabase key; the frontend does not.
- CDP stays on the internal `browser-control` network.
- Every proxy credential is an HMAC bound to one browser session.
- Domain rules are re-read immediately before launch. Disabled policy means fail closed.
- The Hub signs a one-use 60-second live-view ticket only for the session owner
  in the current organization. The gateway exchanges it for a 10-minute opaque,
  HttpOnly/Secure/Partitioned cookie scoped to that session's viewer path.
- Each view request verifies active membership, owner, organization, expiry and
  the exact active Steel session. WebSockets revalidate every two seconds and
  close on expiry, revocation or session replacement (network checks time out).
- The public proxy exposes no `/json`, `/devtools` or Steel `/v1` routes. The
  gateway uses Steel's page casting protocol internally and forwards only
  validated mouse/key messages. Raw CDP, navigation and other Steel mutations
  are rejected. This boundary relies on the pinned backend's single active
  Steel session; a multi-session backend needs an explicit context mapping.
- Ordinary previews are read-only. Input requires both current and desired
  state to be `takeover`; each input batch rechecks this before forwarding.
  Resuming the Agent removes user control without waiting for the next poll.

## Start

Copy `.env.example` to a server-owned secret file, then run:

```bash
docker compose --env-file /etc/hermes/browser.env -f infra/browser/compose.browser.yaml up -d --build
```

Do not publish Steel ports directly. Put its live-view path behind the Hermes Gateway
and validate the signed-in user owns the matching `browser_sessions` row.

## Owner live view installation

Sync `browser-liveview/` alongside `browser-worker/` and `infra/browser/` under
the browser gateway directory. Configure the same random
`BROWSER_LIVEVIEW_SECRET` (at least 32 characters) and public HTTPS
`BROWSER_PUBLIC_VIEW_BASE_URL` in the Hub's server env and `browser.env`.
Set `BROWSER_HUB_ORIGIN` in `browser.env` to the authenticated Hub HTTPS origin.
These are server env fields; none use the `NEXT_PUBLIC_` prefix.

Deploy the Hub routes before enabling `compose.liveview.yaml`.
`enable-liveview.sh` checks both env files before changing the host. It builds
the gateway, starts it behind nginx on host loopback port 9224, and preserves
the existing Caddy public HTTPS entry. The authenticated entry is
`/api/browser/sessions/<id>/live-view`; stored Steel URLs are not rendered.
Reopening from the Hub renews an expired view. Restarting the gateway revokes
all cookies and WebSockets. No deployment is performed by unit tests.

## Pinned Steel compatibility fixes and login evidence

`steel/Dockerfile` pins the deployed Steel image and applies a fail-closed patch
to both shipped TypeScript and executed JavaScript. It corrects profile-directory
operator precedence, avoids Puppeteer 23.6's no-argument listener cleanup calling
`Browser[Symbol.dispose]` prematurely, and propagates shutdown failure after
cleanup. A new upstream image must be reviewed if these exact source shapes change.

It also patches the pinned Puppeteer 23.6.0 ESM and CJS connection implementations
to count outstanding manual attachments per target. A plain Set loses track when
Steel's live-details readers overlap; detaching the misclassified session then
removes the page from Puppeteer's registry while the actual Chrome page survives.
The patch covers overlapping requests and releases tracking on attachment errors.
`lib/steel-preview-targets.test.ts` exercises this against real isolated Chromium;
the repository-root `deploy/verification/steel-liveview-smoke.mjs` additionally
checks the full Steel discovery and cast lifecycle in a disposable container.

`../../deploy/verification/steel-profile-smoke.mjs` is run inside a disposable,
network-disabled canary. It uses only a synthetic local login form and tests
A/B/A/B cookie restoration and temporary-session isolation with no extra sleep
or test-side page closing. Evidence is in
`docs/plans/2026-09-08-steel-profile-canary.json`. It does not prove that a third-party
site will keep a login forever; that site may require reauthentication or MFA.

Legacy login data in the image's former shared `user-data-dir` must not be copied
into a user's profile: its ownership cannot be established. Existing profiles
that used that broken path need a fresh owner sign-in after rollout. Temporary
profiles use unique paths under `/tmp/hermes-browser-sessions/` and are discarded
when the Steel container is recreated. Persistent profiles remain only on the
Steel `browser-profiles` volume.

## Jev bounded browser runs

See [Browser v2 wiring](../../docs/BROWSER_V2_WIRING.md) for the migration,
company-only service credential, gateway/worker network overlays and measured
OpenRouter replay + Chromium results. Provider keys belong in the gateway only.
