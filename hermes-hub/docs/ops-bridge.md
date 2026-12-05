# Hermes ops bridge — My Saad's audited full-permission surface

Status: **implemented 2026-08-08** (pilot, single runtime).

The owner asked for My Saad to have *all* permissions — read this repo, edit
it, deploy it, restart services. This document is the design and runbook for
the surface that delivers that: full capability, never a free-form shell, and
every action in an append-only audit log.

## Why a bridge at all

Saad runs inside a container on the droplet. It could not reach the host
directly (rootless-docker networking puts the bridge gateway in its own
network namespace), and even if it could, host operations (systemctl,
`deploy/release.sh`, journalctl, docker) are not something a container should
hold raw. So there is a single root-owned service on the host that owns those
capabilities and exposes them through an allowlisted, token-gated API on a
UNIX socket inside the runtime's `/opt/data` bind mount.

```
personal container (/opt/data/.hub/hermes-ops)
        │  unix socket + bearer token
        ▼
hermes-ops-bridge.service (root, on the host)
        ├─ git reads in /home/hermes/hermes-ops/repo
        ├─ git edits + commit + push (credential helper, no argv leak)
        ├─ deploy/release.sh --target staging|prod (background job)
        ├─ systemctl status/restart/start/stop (allowlisted units)
        ├─ journalctl tails
        ├─ docker ps/logs/inspect (rootless socket as hermes)
        ├─ deploy/hermes-backup.sh (background job)
        └─ /var/log/hermes-ops/audit.jsonl — every request, job outcome included
```

## Trust model

1. **No arbitrary commands.** Every endpoint is a fixed verb. Git read verbs,
   service units, docker actions and container names are allowlisted; every
   argument must match a conservative character set (`[A-Za-z0-9_.:/@~^=+%,-]`),
   so an argument can carry data but never shell.
2. **Socket + token.** The socket lives at `<runtime>/.hub/hermes-ops.sock`,
   visible only to that runtime's container and root on the host. The bearer
   token is compared in constant time (`hmac.compare_digest`) and the client
   copy is 0600, owned by the runtime user.
3. **Audit everything.** `audit.jsonl` records actor (`saad`), verb, a bounded
   argument preview, status and duration for every request, plus every
   background job outcome. Saad can read it back (`hermes-ops audit`) and the
   owner can tail it on the host.
4. **Secret-shaped paths are refused** in `repo/edit` (`.env*`, `*token*`,
   `*secret*`, key material) and file paths cannot escape the checkout.
   `GITHUB_TOKEN` is injected through a git credential helper subprocess, so
   it never appears in argv or the audit preview.
5. **Long operations are background jobs.** A release build takes minutes and
   the agent's terminal tool times out at 180s. `release` and `backup` return
   a `job_id` immediately; the client polls with `hermes-ops job <id>`. This
   is the same notify-when-done shape as the rest of the long-task work.

## Boundaries (deliberate)

- **No SSH key for the MacBook, no MacBook-local files.** The bridge operates
  the droplet checkout and droplet services. Repo *origin* pushes go over
  HTTPS with `GITHUB_TOKEN`; the MacBook key never leaves the MacBook.
- **No Supabase project-key exposure.** Deploys run the gated
  `deploy/release.sh` (migration-ledger parity included) using the tracked
  `.remote-ledger` snapshot and the `supabase/.temp/project-ref` file written
  at install time — no Management API PAT is stored on the droplet.
- **Prod deploys are allowed but audited**, and the skill tells Saad to state
  what changed before touching prod.

## Install

From the workstation (as root on the droplet):

```bash
scp -r deploy/ops-bridge root@203.0.113.10:/tmp/ops-bridge
ssh root@203.0.113.10 \
  'bash /tmp/ops-bridge/install-ops-bridge.sh \
     --runtime-dir /home/hermes/runtimes/data/u-0000000000000008-personal \
     --project-ref <ref> \
     [--github-token <token>]'
```

The installer is idempotent: it generates a new token on first run, keeps an
existing one, clones/refreshes the checkout, installs the localhost deploy
key for `release.sh` (root@localhost), installs the service, and drops the
client + token + skill into the runtime.

If `--github-token` is omitted but `<runtime>/.hub/github-token` already
exists (the personal GitHub CLI token), the installer copies it so pushes work
out of the box; the owner can replace it later with a scoped fine-grained PAT
(Contents: Read/Write on `your-org/hermes`) by editing
`/home/hermes/.config/hermes-hub/ops-bridge.env`.

## Agent usage

The skill (`runtime-worker/skills/hawala/ops/SKILL.md`) teaches Saad the
verbs: `repo-read`, `repo-sync`, `repo-edit -m … -f local:repo`, `release
--target staging|prod`, `service`, `logs`, `docker`, `backup`, `job`, `audit`.

## Host ops

- `systemctl status hermes-ops-bridge`
- `tail -f /var/log/hermes-ops/audit.jsonl`
- `journalctl -u hermes-ops-bridge -n 200 --no-pager`

## Rotating the token

```bash
new="$(openssl rand -hex 32)"
sed -i "s|^HERMES_OPS_TOKEN=.*|HERMES_OPS_TOKEN=${new}|" \
  /home/hermes/.config/hermes-hub/ops-bridge.env
printf '%s\n' "$new" > /home/hermes/runtimes/data/<runtime>/.hub/ops-token
chmod 0600 /home/hermes/runtimes/data/<runtime>/.hub/ops-token
systemctl restart hermes-ops-bridge
```
