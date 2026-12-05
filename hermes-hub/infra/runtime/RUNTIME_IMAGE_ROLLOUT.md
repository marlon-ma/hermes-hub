# Runtime image rollout contract

Hermes Hub depends on a small, versioned `api_server.py` compatibility patch.
The patch is not optional: an upstream-only image cannot provide the
`session-chat-v1` Stop/reconciliation contract expected by the Hub.

## Identity and trusted inputs

- Source artifact: `runtime-worker/patches/hermes-agent-api-server-session-chat-v1.patch`
- Installed artifact: `/usr/local/share/hermes-hub/patches/hermes-agent-api-server-session-chat-v1.patch`
- Updater: `/usr/local/sbin/hermes-upstream-update`
- Image tag: `hermes-agent:<upstream-sha-prefix>-h<patch-sha256-prefix>`
- Converged manifest: `/home/hermes/.local/state/hermes-hub/current-runtime-image.json`

The installer makes the updater and patch root-owned. The updater rejects a
missing, empty, non-UTF-8, or multi-file patch and runs `git apply --check`
before applying it to a detached upstream worktree. A rejected patch aborts
before `docker build`; there is no unpatched fallback.

The schema-1 manifest contains the image tag, full upstream commit, full patch
SHA-256, and update time. It is written atomically only after the canary, every live
Personal deployment, health checks, and a final `docker inspect` inventory all
agree on the candidate image.

## Release ordering

`deploy/release.sh` installs the release's updater and patch, then runs:

```sh
hermes-upstream-update --install --repatch-current --skip-soak --no-notify
```

This preserves the current upstream revision while reconciling the release's
patch digest across the fleet. The Hub symlink is flipped only after that step
succeeds, so a Hub that requires `session-chat-v1` is not activated ahead of
its runtime capability.

Hosts created before the manifest may already be mixed. Their one-time
bootstrap revision is the reviewed production pin
`1be70d63548845eb8918c08ed698cda0674cf9a7` (override with
`HERMES_RUNTIME_BOOTSTRAP_SHA`). After the first converged roll, the manifest's
full upstream SHA replaces this migration seed.

Normal upstream updates use the full canary and soak path:

```sh
hermes-upstream-update --check
hermes-upstream-update --install
```

If a roll stops partway, the old manifest remains authoritative and the fleet
is reported as mixed. A later run inventories real container `Config.Image`
values and reconciles the mixed fleet; stale deployment env files are never
treated as proof of convergence. Each project must expose exactly one live
pre-roll image before its env is changed, and rollback health is checked rather
than inferred from a successful Compose command.

## New runtime gate

The provisioner reads the converged manifest when `--image` is omitted. It
fails before creating directories, secrets, or compose state when the manifest
is missing, malformed, legacy (no patch digest), or internally inconsistent.
An explicit `--image` recovery override must also use the patched tag form.
Compose files require `HERMES_IMAGE`; they no longer default to a historical
upstream-only pin.

## Scope of run recovery

`session-chat-v1` keeps queued/running/stopping and terminal run state in the
live API-server process for one hour. This supports an immediate Hub-process
restart reconciliation through `GET /v1/runs/{run_id}`. It is not a durable
runtime-process restart ledger: restarting the runtime itself loses that
in-memory status and the Hub must retain its uncertain/review barrier.
