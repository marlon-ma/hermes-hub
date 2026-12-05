# Hermes Runtime Worker

This outbound-only worker polls employee-scoped jobs from Supabase, calls the
private Hermes API on `127.0.0.1`, and appends SSE events back to the same job.
It does not expose a new public port and authenticates as a dedicated Supabase
Auth user constrained by RLS.

The same worker claims assigned Personal provisioning requests. New employees
receive one dedicated Personal container; Company Brain remains the single
organization-owned runtime and is never duplicated per employee. Provisioning
uses a loopback-only port, a private bind-mounted volume, a per-runtime API
secret, and a Docker network unique to that employee's Compose project.

Required environment variables are documented in `.env.example`. Secrets are
installed directly on the runtime host and must never be committed.

`HERMES_RUNTIME_TARGETS_FILE` points to a JSON object keyed by immutable
`runtime_id`. The file must be owned by the worker account with mode `0600` and
contains the loopback URL, container API key, internal profile, and workspace
mode for each runtime. Personal connection control also requires the exact rootless
`container_ref`; it is never inferred from a user-controlled value. Jobs without an exact configured runtime ID are never claimed, and
there is no shared-runtime fallback.

```json
{
  "00000000-0000-4000-8000-000000000000": {
    "base_url": "http://127.0.0.1:9122",
    "api_key": "replace-me",
    "container_ref": "rootless-container-id",
    "profile": "default",
    "workspace_mode": "personal"
  }
}
```

Outside apps — Gmail, Calendar, Drive, Slack, GitHub, Linear and the rest of
the Composio catalog — are connected from the Hub's Connectors page, not from
this host. The provisioner installs no provider credential into a Personal
Volume: the runtime reaches an app only through `personal_tool_gateway.py`,
which forwards to the composio-broker container with a per-runtime bearer the
agent never holds. Set `COMPOSIO_PERSONAL_API_KEY` on the Hub and pass
`--composio` (or `HERMES_COMPOSIO_ENABLED=true`) when provisioning.

## Company Brain configuration jobs

The Marlon-only Company Brain control plane stores versioned, non-secret
desired configuration in Supabase. Set `HERMES_COMPANY_CONFIG_PATH` to the
explicit Company Runtime `config.yaml` on the worker host to enable apply jobs.
The worker validates the same safety ceilings as the dashboard, preserves
existing MCP and platform bindings, writes atomically, checks the assigned
Company Runtime health endpoint, and restores the previous file if the health
check fails.

Long-lived provider credentials are not part of configuration revisions. They
remain in the runtime host's mode-0600 secret environment files or private
Company volume.

## Company Brain connection jobs

Notion uses Hermes' native MCP OAuth flow against the official
`https://mcp.notion.com/mcp` endpoint. GitHub uses the official read-only
remote MCP endpoint and accepts a fine-grained PAT. Optional GitHub OAuth App
login is enabled by injecting `HERMES_GITHUB_MCP_CLIENT_ID` and
`HERMES_GITHUB_MCP_CLIENT_SECRET` into the Company container. Provider tokens
are persisted only in the private Company runtime home. The database
transition trigger clears OAuth codes and one-time bearer tokens from each job
as soon as the Worker completes it.

## Read-only support diagnosis

The Company Runtime exposes local stdio MCP servers for Intercom, GitHub, and
Sentry. Each server contains retrieval tools only; it does not expose reply,
comment, assignment, resolution, merge, or other mutation operations.
`ensure-company-capabilities.py` installs the non-secret command bindings and
environment-variable references, while `provision-pilot-runtimes.sh` copies
the server code into the private Company volume.

Provide only least-privilege credentials in the Company Runtime secret env:

- `INTERCOM_ACCESS_TOKEN`
- `GITHUB_TOKEN`
- `SENTRY_AUTH_TOKEN`, `SENTRY_ORG`, and `SENTRY_PROJECT`

The Hub's `/support` analysis endpoint targets these tools through the Company
Runtime. Missing credentials disable the corresponding lookup instead of
granting a fallback write path.

## Browser execution context and image transport

For a profile intended to use managed Hub browsers, append `browser` to that
profile's `agent.disabled_toolsets` in `config.yaml`, preserving its existing
disabled entries and all unrelated configuration. Do this only for the selected
profile (for example, `/opt/data/profiles/support-triage/config.yaml`), not every
profile or the runtime's global configuration. Keep `terminal`, `skills`, and
the enabled `hawala-hub` MCP server available. This removes the native browser
tool schemas while preserving terminal access for other tasks and owner-scoped
MCP browser actions.

The API server resolves `platform_toolsets.api_server`; a top-level `toolsets`
list or a `platform_toolsets.cli` list does not restrict Hub chat. The pinned
upstream resolver applies `agent.disabled_toolsets` after expanding that
platform's defaults and adding its MCP servers. Verify the resulting API tools
contain the `hawala-hub` browser tools and no native `browser_exec` or
`browser_navigate` family before accepting the profile. The installed
`hawala-browser` skill directs missing broker/context failures back to the
operator and maps browser testing skills such as `dogfood` onto broker actions.
Skills are indexed by name and description, then loaded by `skill_view`; their
presence alone does not enforce routing. Disabling native tools is a capability
restriction, while the skill's prohibition on terminal browser workarounds is
an instruction, not a filesystem or process sandbox.

The host `ProfileMultiplexSync` issues a signed browser token for each served
personal profile, writing only that token to its `.env` and `hawala-hub` MCP
headers. The registry validates runtime, profile, signature and expiry on every
HTTP request; tool arguments cannot select a different Agent. Installation
must uniquely match the active profile. Browser access and extra sharing still
use their existing policy checks; the owner's ordinary preview needs no extra
sharing flag.

Keys live under `HERMES_RUNTIME_ROOT/secrets/browser-context/<runtime-id>/` and
are mounted read-only only into that runtime's registry. The installer prepares
existing targets' key directories as the host `hermes` user before compose;
new provisioning does the same and runs the profile sync before exposing its
target. Tokens rotate daily with a 48-hour expiry. The companion runtime MCP
patch binds each browser RPC to its caller's profile, then reloads that profile's
token when the HTTP request is sent. MCP 2 carries this immutable binding through
its queued transport messages, including cancellation; a shared connection's
creator never supplies another caller's identity. Handshakes carry no browser
identity. Browser RPCs without the binding, or multiplex calls with a missing
profile override, fail closed. Deploy the migrations,
registry/module payloads, compose mounts and matching runtime patch together.
A legacy registry missing the key mount fails closed for browser context.

The registry executes `/opt/registry/agent_registry_mcp.py` and imports its
companion module from separate read-only host file mounts. `HERMES_WORKER_ROOT`
must point at the installed host payload directory. The Agent's writable data
volume is not an executable source for the registry: even a root-owned `.hub`
can be renamed by an Agent that owns its parent. Existing compatibility files
under `.hub` are kept root-owned, but those permissions alone do not provide
the registry's isolation boundary.

For an existing fleet, run the installed
`reconcile-personal-runtimes.py --browser-only` first to review the changes,
then add `--write` to prepare just the two compatibility payloads and signing
key directories. This command never restarts a container or interrupts a turn.
After installing the host payloads and updated compose, recreate each
`personal-agent-registry` service in its existing compose project during the
rollout; a restart alone does not add mounts, and file bind mounts can retain
the previous inode after an atomic host update. Apply the matching runtime
image and restart its gateway only when its current task has finished. Run
the profile synchronizer before the Agent acceptance test. Do not consider
preparing files alone a completed deployment.

`python registry-mount-canary.py --image <already-installed-runtime-image>`
checks these mount boundaries in disposable containers with no network and
only synthetic files. It does not mount any user volume or real secret. Other
historical helper services that still execute files from `.hub` require a
separate audit; this change isolates the browser registry only.

Profiles share a personal runtime filesystem and Unix identity. These signed
claims bind ordinary MCP calls to their configured execution profile; they are
not a new filesystem sandbox between mutually hostile profiles.

The same synchronizer supplies a complete company Codex auxiliary vision route
only for empty/automatic vision settings and a recognized existing internal
model-gateway URL. It preserves explicit auxiliary configuration and the main
model. Both fresh provisioning and existing profiles use this routine.

For a staged rollout to one existing runtime, `renew_browser_context.py` provides
browser-only renewal without replacing the fleet's profile synchronizer. Bind
both `--runtime-id` and `--container`; the helper checks that pair against the
host's runtime-targets file before executing either Docker command. It enumerates
non-deleted profiles in that container, reads its existing host signing key, and
updates browser tokens/headers, the browser MCP connection defaults, and only
missing/automatic vision configuration. Main models, explicit auxiliary routes,
unrelated MCP entries, provider secrets, and platform/security settings survive.
The regular profile sweep also preserves the browser fields.

Run this helper as the rootless Docker owner (`hermes`) with the Docker socket
environment from the runtime worker. Its code and imported `browser_context.py`
and `profile_multiplex_sync.py` must be root-owned and read-only outside the Agent
data volume. The per-runtime signing key stays in the host/registry mount; the
helper does not recreate a missing key. A systemd `Type=oneshot` service with
`TimeoutStartSec=110` and a timer using `OnUnitInactiveSec=120` prevents overlapping
runs; the two Docker calls have 30-second and 60-second limits. Errors return
nonzero and report only their type, never private command output. Pause the timer
and await an active renewal before recreating its runtime. Include its unit files
and enabled/active state in the scoped rollout backup and rollback.

Verify this path with `python -m unittest test_renew_browser_context
test_browser_context_sync`. These checks exercise actual profile-file writes,
explicit configuration preservation, target mismatch, and bounded failures.

Successful screenshots are MCP `ImageContent` plus short JSON metadata. Browser
worker/database JSON remains unchanged. `browser_action_result(session_id,
action_id)` reads a pending action's eventual result without submitting it
again. A result transport failure after successful enqueue also retains the
same recovery handle. Read-only polls deliberately bypass the mutation
idempotency cache. The 50-second polling allowance is nominal; existing
Supabase request timeouts still contribute separately to elapsed time.

For local transport tests, create a venv from `requirements-browser-tests.txt`
and run from `runtime-worker/`:

```sh
python -m unittest -v test_browser_context test_browser_context_sync test_browser_broker_contract test_browser_mcp_http test_agent_registry_mcp test_profile_multiplex_sync test_provision_employee_runtimes test_reconcile_personal_runtimes test_installer_ships_worker_imports
```

Repeat `test_browser_mcp_http` with MCP 2.0.0 in a separate venv. The HTTP tests
exercise stateful and stateless real SDK transports, per-request identity,
image content and fresh result polling. The optional modules are skipped when
MCP/httpx are absent from the minimal host test environment. From `hermes-hub/`,
`BROWSER_CONTRACT_PGHOST=/tmp node --test lib/browser-profile-contract.test.ts`
creates and drops only its own local PostgreSQL database for ownership and
read-only recovery contracts.
