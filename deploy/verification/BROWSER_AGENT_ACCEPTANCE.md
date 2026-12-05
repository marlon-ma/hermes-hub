# Browser Agent acceptance

`browser-agent-smoke.py` sends a real command to the Hub's `/api/hermes/chat`,
consumes the session SSE, then reconciles the same command ID through command GET.
It does not call Playwright, worker functions, broker tools, or a model directly.
Run it after deploying the candidate runtime and Hub to a **dedicated test
installation owned by the supplied authenticated test account**.

Without explicit configuration it prints `status: skipped`, `agent_executed:
false`, and exits **77**. This is not a passing canary. This change has not run a
new Agent command against the old production deployment.

## Configuration and execution

Create a private JSON configuration outside the repository:

```json
{
  "dedicated_test_environment": true,
  "hub_url": "https://your-staging-hub.example",
  "owner_cookie_file": "/private/path/staging-owner-cookie.txt",
  "agent_id": "11111111-1111-4111-8111-111111111111",
  "installation_id": "22222222-2222-4222-8222-222222222222",
  "recovery_principal": "CURRENT_OWNER_MEMBERSHIP_SHA256_FROM_THE_HUB",
  "workspace_mode": "personal",
  "scenario": "fixture",
  "fixture_url": "http://your-test-fixture:8800/fixture",
  "timeout_seconds": 300
}
```

The cookie file must be a regular file with mode `0600`, containing the raw
Cookie header value on one line. The script never prints it or sends it off the
configured Hub origin. Redirects are disabled. `recovery_principal` is the
server-derived chat recovery namespace for that membership, not an API key.
`agent_id` is the Agent definition ID; `installation_id` is its owned test
installation. The owner-gated browser control endpoint must confirm that
installation is browser-enabled before any command is sent.

```bash
python3 deploy/verification/browser-agent-smoke.py \
  --config /private/path/browser-smoke.json \
  --output /private/path/browser-smoke-run-001
```

The output directory must not exist. The exact request body is saved before POST
in a mode `0600` file. A transport error is reconciled using the **same** command
ID, with a Stop request for that test command; it never automatically retries
with a fresh identity. Use the saved `request.json` and command IDs to inspect an
uncertain run before starting another test. The script does not resolve a
command's uncertainty or acknowledge external effects on behalf of the owner.

## Fixture and Airbnb scenarios

Host the included synthetic form on a network reachable by the dedicated browser
and allowed by its existing browser policy:

```bash
python3 deploy/verification/browser-agent-smoke.py --serve-fixture \
  --fixture-bind 0.0.0.0 --fixture-port 8800
```

This only serves the repository fixture and escaped results page. It creates no
Agent task. Restrict this listener to the test network. The default bind is
loopback. The Agent must dismiss the informational modal, enter Los Angeles,
September 17–20, 2026, 1 adult, check Parking, select Entire home, submit, and
observe the resulting page. The result query must contain those exact values.

For the external canary, set `scenario` to `airbnb`. The task is fixed to Airbnb
in English, Los Angeles, September 17–20, 2026, 1 adult. It searches only: no
booking, payment, credentials, or messages. Login, CAPTCHA, consequential unknown
dialogs and manual takeover are **blocked**, not passed. The test does not
attempt to bypass them. Run each scenario in a separate output directory.

## What is verified

Passing requires all of the following:

- Authoritative command state `succeeded` with a durable assistant-message ID.
- The Agent's final JSON identifies a valid result URL, session and actual
  evidence action IDs. A constructed search URL by itself cannot pass.
- The session belongs to the explicitly configured test installation.
- The referenced actions succeeded after the test began. Both a DOM observation
  or extraction and a JPEG screenshot on the correctly parameterized results
  URL must be present; result DOM must contain the destination and result terms.
- Real `model.started` and browser `tool.started` SSE events were received.
- No owner control intervention or authoritative-history/transport failure occurred.

The report records redacted event metadata, canonical tool/action IDs, separate
browser queue/execution times, and screenshot hashes/files. Screenshot bytes and
cookies are never embedded in the JSON report. Full tool args, typed values and
model reasoning are excluded from event metadata. Screenshot artifacts are
private files and may contain what the test account can see on that page.

The owner-scoped `/api/browser/sessions/{sessionId}/events` endpoint exposes only
immutable IDs, types, timestamps and a fixed control-action enum. Before POST,
the runner captures latest event cursors for existing sessions of the dedicated
installation. After completion, it follows all pages after that boundary (all
history for a newly created session). Owner takeover/pause/resume requests and
worker takeover events block an autonomous pass, even if takeover and resume
occur milliseconds apart and the final session is running again.

Migration `20260908143000_browser_control_event_history.sql` records owner
control intent in the same transaction as `desired_state`. The API requires its
`owner-control-events-v1` marker RPC, so a mixed deployment with an old writer
cannot falsely certify an empty event history. Missing/malformed history,
nonadvancing cursors and incomplete pagination fail closed. This does not depend
on client/server clock agreement. The runner still uses browser action timestamps
to reject old DOM/screenshot evidence.

This is not a visual similarity or OCR benchmark; random pixel capability probes
are documented in `hermes-hub/docs/plans/2026-09-08-browser-options-and-auth.md`.

Exit codes: **0 passed**, **1 failed**, **2 blocked**, **77 skipped**.

```bash
python3 -m unittest discover -s deploy/verification -p 'test_browser_agent_smoke.py' -v
```
