# Production verification tools

These scripts exercise the Agent Builder against an already-running Hermes staging or
production host. They were promoted from one-off root-level scripts so that the repository
root stays clean and the checks can be reused without embedding a person's email address
or container name.

The Agent Builder scripts are not CI tests: each creates profiles, agents, or tasks
in the selected runtime. Run them only when that mutation is intentional. The
anonymous browser access check below is read-only and requires no credentials.

## Required configuration

```bash
export VERIFY_EMAIL='operator-or-test-user@example.com'
export VERIFY_CONTAINER='hermes-personal-...'
```

Optional overrides:

```bash
export VERIFY_HUB_ENV='/home/hermes/.config/hermes-hub/hub-test.env'
export VERIFY_BASE_URL='http://127.0.0.1:3001'
```

The scripts read Supabase credentials from `VERIFY_HUB_ENV`; they never print or persist
credential values. They expect the rootless Docker socket and runtime layout documented
by the deployment runbooks.

## Tools

- `verify-agent-builder-new-user.py` creates an Analyst for a new user and verifies the
  profile has a model-gateway credential and can run a task.
- `verify-agent-builder-librarian.py` rebuilds a Librarian profile and verifies a task.
- `verify-agent-builder-fleet.py` repairs any missing template agents and runs a read-only
  test task for each one.

Example:

```bash
python3 deploy/verification/verify-agent-builder-new-user.py
```

## Browser Agent acceptance

The new owner-gated fixture/Airbnb acceptance runner uses real Hub chat commands, SSE, durable command status and browser evidence. Configuration, exit codes and limitations are documented in [BROWSER_AGENT_ACCEPTANCE.md](BROWSER_AGENT_ACCEPTANCE.md).

Container deployment guards must compare environment variables as unique key/value
mappings, since Docker can reorder their array representation on recreation.
`check-worker-environment-contract.py --activation-script /path/to/activate-worker.py`
checks the actual reviewed contract function with synthetic values: reordering
must pass; changed or missing values must differ; duplicate keys must be rejected.
The checker does not execute the deployment entry point or read live credentials.

## Anonymous browser access release gate

```bash
python3 deploy/verification/check-browser-anonymous-access.py \
  --base-url http://127.0.0.1:3001
python3 -B -m unittest discover -s deploy/verification \
  -p 'test_browser_anonymous_access.py' -v
```

The checker sends credential-free GET requests to the browser live-view and event
routes. It accepts 401/403 or a redirect to the same origin's exact `/login` path,
without following redirects. The former one-off activation gate followed the
Hub's expected 307 to a 200 login page and then incorrectly treated that as
anonymous access. Success responses, unrelated or external redirects, missing
routes, server errors and transport failures fail this gate. Exit codes are 0
for both routes denied, 1 for a failed check, and 2 for invalid arguments.

Run against both the loopback and public Hub origin during release verification.
This checks anonymous denial only: the session proxy can deny a missing route, so
keep the candidate BUILD_ID/static-asset checks and authenticated owner-preview
acceptance as separate gates. This script creates no Agent task, login session or
browser session, and never reads or prints response bodies.

## Caddy chat streaming regression

[Caddy streaming verification and guarded rollout](../caddy/README.md) reproduces
the deployed zstd buffering problem in an isolated loopback pipeline and verifies
incremental chat frames plus retained compression on neighboring JSON routes.
`check-caddy-sse.py` creates no Agent command and does not change live Caddy config.

## Owner preview authorization

[Owner preview diagnosis and restricted-role verification](BROWSER_LIVE_VIEW_AUTHORIZATION.md)
documents the server-to-server authorization repair, focused PostgreSQL/route
tests, and the remaining real preview acceptance boundary.
