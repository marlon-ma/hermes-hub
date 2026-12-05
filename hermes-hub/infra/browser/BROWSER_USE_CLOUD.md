# Browser Use Cloud trial

This is an operator-run trial of Browser Use **browser infrastructure**, using
Saad's existing `BrowserObservation`, browser actions and optional Jev loop.
It does not call Browser Use's hosted Agent, switch the Hub's default provider,
modify production browser sessions, or migrate saved logins. Steel remains the
production implementation. The public-page cloud smoke passed on 2026-09-20;
see `docs/plans/2026-09-20-browser-use-cloud-smoke.json` for sanitized evidence.
This confirms browser connectivity and page reading, not Jev task success or
production Hub integration.

## Configure

Create a project API key at
[Browser Use Cloud](https://cloud.browser-use.com/settings?tab=api-keys&new=1).
Keep it server-side; do not paste it into chat, source code, a `NEXT_PUBLIC_*`
variable, or a command argument.

Copy `browser-use.env.example` to a private file outside the repository (for
example `~/.config/saad/browser-use.env`), set its mode to `0600`, and populate
`BROWSER_USE_API_KEY` using a local editor. The smoke needs only this key.
Jev goals also need the existing model gateway address/token and a configured
`BROWSER_TEXT_MODEL`. Do not substitute a direct model provider key.

The existing browser-worker image already includes Python Playwright. For a
local virtualenv, install the same dependency with
`python -m pip install 'playwright>=1.49,<2'`. No local Chromium download is
needed for a real cloud run. Local browser tests do require Chromium.

From `hermes-hub/browser-worker`, load only your trusted config file:

```sh
set -a
. "$HOME/.config/saad/browser-use.env"
set +a
python3 -B trial_browser_use_cloud.py --check
```

`--check` makes no network requests. It returns code 2 and missing variable
names when not configured, without printing secret values. It does not verify
the key, account balance or model availability.

## Public-page smoke

```sh
python3 -B trial_browser_use_cloud.py
```

This creates one temporary V4 browser with a five-minute provider timeout,
connects over CDP, navigates to `https://example.com/`, observes its DOM through
our existing executor, and asserts that visible text contains `Example Domain`.
It then disconnects CDP and **explicitly stops the cloud browser**. The report
must show `outcome: completed`, `checks_passed: true`, and
`browser_stopped: true`. No model is called.

Residential proxy and recording are off by default. Direct traffic and browser
time are still billable. Use `--proxy-country us` to explicitly test with a
billable residential proxy. This trial never purchases credits or enables
automatic recharge. Current rates: https://browser-use.com/pricing.

## Same Jev, different browser host

```sh
python3 -B trial_browser_use_cloud.py --check --goal 'Read the page'
python3 -B trial_browser_use_cloud.py \
  --url https://example.com/ \
  --goal 'Read this page and finish when Example Domain is visible. Do not leave the page.' \
  --expect-text 'Example Domain' \
  --max-steps 5 \
  --timeout-minutes 5
```

Use authorized test sites and accounts for subsequent form trials. This is an
operator tool, not an authenticated end-user Hub endpoint. It does not inherit
Hub domain policies, RLS, the Steel CONNECT proxy, approval history or takeover
controls. Do not expose it as a production chat tool. It always uses a fresh
temporary profile; existing Steel profiles are not portable by ID.

The existing Jev loop stops on blocking login/confirmation dialogs and returns
its outcome. `done_claimed` is not proof of goal completion. `checks_passed`
only reports the exact requested visible-text check; `goal_verified` remains
false. A stopped/stuck/budget-limited loop is an incomplete result, not success.

Reports include create/connect/total timing, observed control count, Jev step
and decision-token counts when applicable, and provider-reported
`browserCost`, `proxyCost`, `proxyUsedMb` when returned. Provider amounts at stop
may settle later and exclude our model-gateway bill. They are not an all-in
task cost estimate. Browser/CDP/live URLs, entered field text and raw page
content are omitted.

For a useful comparison, run the same task against Steel and this browser with
the same Jev model, proxy country, step budget and success checks. Compare
verified results and end-to-end time, including failures. The adapter's local
fixture tests do not demonstrate remote reliability or relative success rate.

## Cleanup and recovery

The browser ID is printed to stderr as soon as creation succeeds. A unique
`trial_id` is also stored in Cloud metadata. Creation is never automatically
retried: an HTTP timeout can still have started a paid browser. Inspect the
Cloud dashboard using that trial label before starting another trial.

Normal completion, exceptions, Ctrl-C and SIGTERM attempt explicit API stop.
If stop fails or cannot be confirmed, the command exits nonzero and reports
`cleanup_failed`. Recover using the browser ID (not the CDP URL):

```sh
python3 -B trial_browser_use_cloud.py --stop BROWSER_UUID
```

Or stop that exact browser in the Cloud dashboard. SIGKILL or machine failure
cannot run cleanup; the short provider timeout bounds the remaining lifetime.
Disconnecting Playwright alone does **not** stop the cloud browser.

## Before connecting the production UI

The native `liveUrl` grants browser control to anyone holding it. Browser Use's
documented read-only iframe wrapper is a UI restriction, not server-enforced
authorization. Our current gateway enforces session ownership and takeover
before forwarding input. A production provider must preserve that contract,
including revocation and provider identity checks, rather than publishing the
native live URL as an equivalent replacement.

Production rollout also needs explicit database provider support, per-session
CDP routing, policy enforcement, profile ownership/lifecycle and cancellation
reconciliation. These remain separate from this trial; no migration or default
switch is included here.

## Verification

```sh
python3 -B -m unittest test_browser_use_cloud test_trial_browser_use_cloud -v
```

The suite covers REST contracts, redacted errors, no duplicate creates,
confirmed cleanup, failures/interruption, Jev completion semantics, and the
existing executor in real local Chromium. External API calls are substituted
in these tests; real cloud validation requires the smoke command above.

API contract checked against
[V4 OpenAPI](https://docs.browser-use.com/openapi/v4.json),
[browser quickstart](https://docs.browser-use.com/cloud/browser/quickstart),
[preview semantics](https://docs.browser-use.com/cloud/browser/live-preview)
and [billing lifecycle](https://docs.browser-use.com/cloud/guides/billing)
on 2026-09-20.
