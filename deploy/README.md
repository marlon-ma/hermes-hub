# deploy/ — reliability & ops artifacts

Real, runnable artifacts for the `hermes-pilot-01` droplet. **Nothing here runs in CI
or in a worktree.** Each item is *staged* for the owner to install on the droplet;
several perform irreversible production I/O (backups, deploys, service restarts).

Install locations follow the existing convention (`/usr/local/sbin` for scripts,
`/etc/systemd/system` for units). Secrets never live in these files — they come from
`0600` root env files read at run time.

## One-command deploy

```bash
./deploy-hub.sh staging          # deploy the -test stack
./deploy-hub.sh prod             # deploy production (requires --allow-dirty if the tree is dirty)
./deploy-hub.sh staging --dry-run
```

`deploy-hub.sh` loads the DigitalOcean SSH key from the macOS keychain,
verifies connectivity (including the UFW source-IP allowlist), runs
`pnpm typecheck && pnpm lint`, pins the linked Supabase project, then hands off
to `release.sh --target <target>` — the three production gates stay mandatory.
See `release.sh` for what each gate catches.

**No Supabase token required.** Gate 1 (migration-ledger parity) uses the live
ledger via the Management API when a PAT is available, otherwise it falls back
to `hermes-hub/supabase/migrations/.remote-ledger`, a repo snapshot that
`release.sh` rewrites after every successful deploy (applied = local minus the
deferred carve-out). The whole deploy is therefore SSH-only.

## Inventory

| Artifact | What it is | Install to |
|---|---|---|
| `deploy-hub.sh` | One-command wrapper: SSH preflight + local gates + `release.sh` | run from workstation |
| `check-migration-ledger.py` | Migration-ledger parity via Management API (gate 1 of `release.sh`; avoids the CLI's IPv6 bug) | run from workstation |
| `hermes-backup.sh` | Nightly consistent snapshot of every runtime home + run ledger | `/usr/local/sbin/hermes-backup.sh` (0700) |
| `hermes-backup.service` / `.timer` | Root oneshot @ 03:30 America/New_York, `Persistent=true` | `/etc/systemd/system/` |
| `hermes-alert` | stdlib Slack notifier for a failed unit (sanitized journal tail) | `/usr/local/sbin/hermes-alert` (0755) |
| `hermes-alert@.service` | Templated `OnFailure=` target | `/etc/systemd/system/` |
| `hermes-ops-digest` | Daily numbers-only Slack digest (errors, starts, disk/mem, cert, backup age) | `/usr/local/sbin/hermes-ops-digest` (0755) |
| `hermes-ops-digest.service` / `.timer` | Root oneshot @ 08:30 America/New_York | `/etc/systemd/system/` |
| `hermes-upstream-update` | Weekly gated hermes-agent update: build → contract check → canary → soak → roll, with rollback | `/usr/local/sbin/hermes-upstream-update` (0755) |
| `hermes-upstream-update.service` / `.timer` | Root oneshot @ Sun 03:00 America/New_York, `--install` | `/etc/systemd/system/` |
| `release.sh` | Gated Hub release (3 automatic gates + release pruning) | run from workstation |
| `verification/` | Explicit, environment-configured Agent Builder production checks | run on the target host |

### hermes-agent updates

`hermes-agent` is upstream (`github.com/NousResearch/hermes-agent`) and every runtime on
the host runs one pinned tag, so an update is a fleet-wide event. `hermes-upstream-update`
makes it a checkable one:

1. **build** a candidate from a detached git worktree — the live checkout never moves;
2. **contract check** inside the candidate image, via
   `hermes-hub/runtime-worker/check-upstream-contract.py`, which asserts the ~35 places
   Hawala reaches into the image are intact (private functions, keyword arguments, CLI
   flags). Those calls are lazy imports inside functions, so they fail in production, not
   in CI — this is the only place they get checked. **Failure aborts before anything is
   recreated;**
3. **canary** the Company Brain runtime first — never an employee's own agent — and roll it
   back if it does not come up healthy;
4. **soak** (default 300s), then roll each Personal runtime one at a time, stopping the
   whole roll at the first failure so one incident cannot become an outage;
5. **notify** `#saad-ops` at every terminal outcome.

The previous image is never deleted; it is the rollback target. Tune with
`HERMES_UPDATE_SOAK` and `HERMES_UPDATE_HEALTH_TIMEOUT`.

The contract check verifies *our integration surface*, not Hermes' own behaviour. A change
in tool semantics or prompt handling will pass it — that is what the canary and soak are
for. After a successful roll, bump the `--image` default in
`hermes-hub/runtime-worker/provision-employee-runtimes.py` so newly provisioned runtimes
match the fleet.

```bash
hermes-upstream-update                 # how far behind are we? builds nothing
hermes-upstream-update --install --dry-run
hermes-upstream-update --install       # the gated pipeline
hermes-upstream-update --install --ref v2026.8.31   # a specific upstream release tag
```

**What to track.** By default the Sunday run targets the tip of upstream `main`. Upstream
also cuts a release tag (`v<year>.<month>.<day>`, e.g. `v2026.8.31` = v0.21.0) roughly
weekly, each a stabilization rollup they stand behind. Set
`HERMES_UPSTREAM_TRACK=release` in the updater's environment
(`/etc/systemd/system/hermes-upstream-update.service.d/*.conf`) to have the timer target
the newest release tag instead; `--sha`/`--ref` still override either.

**Order after a patch rebase.** `release.sh` runs `hermes-upstream-update --install
--repatch-current` before flipping the Hub, i.e. it re-applies the *installed* patch to
the *current* upstream. A freshly rebased patch only applies to the upstream it was
rebased onto (its `Upstream-Ref:` header), so after landing a rebase, roll the runtime
first — `hermes-upstream-update --install --ref <that tag>` — and release the Hub
second. Doing it the other way round aborts with a message that says exactly this.

**Why it stalls, and how you find out how bad it is.** The runtime patch
(`hermes-hub/runtime-worker/patches/`) must apply *exactly*; when upstream edits the same
lines the Sunday run aborts and posts one Slack line — correct, but uninformative. The
`upstream drift` GitHub workflow (`.github/workflows/upstream-drift.yml`, Mondays) runs
`hermes-hub/runtime-worker/upstream_drift.py` against upstream `main` and the newest
release tag and keeps one open issue labelled `upstream-drift` current with: whether the
patch applies, the three-way conflict blocks (file, line, function, size per side), how
many upstream commits touched the patched file, and which private upstream symbols the
worker relies on are still defined. Read that issue before starting a rebase; run the
script locally the same way for any other revision.

The snapshot engine is `hermes-hub/runtime-worker/runtime_storage_snapshot.py`, installed at
`/home/hermes/.local/lib/hermes-hub/runtime_storage_snapshot.py`. It was generalized from a
one-off pre-cutover tool (fixed `profiles/hawala` + `profiles/dashboard`) into per-home
discovery: it now snapshots `state.db` + `kanban.db` + every `profiles/*/state.db` via the
SQLite online-backup API (safe during writes), plus `SOUL.md` / `config.yaml` / `memories` /
`sessions` for the home and each discovered profile.

## Env files (0600, root)

```
/root/.hermes-alert.env      MY_SAAD_SLACK_BOT_TOKEN=xoxb-...   OPS_SLACK_CHANNEL_ID=C0...
/root/.hermes-backup.env     RESTIC_REPOSITORY=...  RESTIC_PASSWORD=...  AWS_ACCESS_KEY_ID=...  AWS_SECRET_ACCESS_KEY=...
```

`#saad-ops` is a private channel; the app already has `chat:write`. If either the token or
the channel id is unset, every script here degrades to a no-op rather than erroring.

## Install (on the droplet, as root)

```bash
install -m 0700 deploy/hermes-backup.sh      /usr/local/sbin/hermes-backup.sh
install -m 0755 deploy/hermes-alert          /usr/local/sbin/hermes-alert
install -m 0755 deploy/hermes-ops-digest     /usr/local/sbin/hermes-ops-digest
install -m 0755 deploy/hermes-upstream-update /usr/local/sbin/hermes-upstream-update
install -m 0644 deploy/hermes-backup.service deploy/hermes-backup.timer \
                deploy/hermes-alert@.service \
                deploy/hermes-ops-digest.service deploy/hermes-ops-digest.timer \
                deploy/hermes-upstream-update.service deploy/hermes-upstream-update.timer \
                /etc/systemd/system/
install -d -m 0755 /var/lib/hermes-ops
systemctl daemon-reload
systemctl enable --now hermes-backup.timer hermes-ops-digest.timer hermes-upstream-update.timer
```

### Verify the alert rail (do not skip)

`OnFailure=hermes-alert@%n.service` fails **silently** when the template or the
script is missing: systemd logs one "Unit … not found" line inside the failing
unit's own journal and moves on, so every alert is lost and nothing says so.
This is not hypothetical — found live on 2026-08-12, with `/root/.hermes-alert.env`
present but both files absent, meaning five units had been alerting into the void
since install. After any install, prove the path end to end:

```bash
ls -l /usr/local/sbin/hermes-alert /etc/systemd/system/hermes-alert@.service
systemctl start hermes-alert@hermes-upstream-update.service   # any unit name
systemctl show -p Result --value hermes-alert@hermes-upstream-update.service   # → success
```

A real post lands in `#saad-ops`. The script prints `no token/channel configured`
to its journal when the env file is missing, so a silent success is a real send.

`hermes-alert@.service` is a template; it is not enabled directly — other units reference it
as `OnFailure=hermes-alert@%n.service`.

## Off-site copy (restic → DigitalOcean Spaces)

`hermes-backup.sh` snapshots to `/home/hermes/runtimes/backups/scheduled/<stamp>/` and prunes
to **7 daily + 4 weekly** on-disk. That is still one physical disk. The off-site layer is
`restic` to a Spaces bucket (same DO account, different failure domain); restic encrypts
client-side, satisfying the *加密备份* requirement in the deployment handoff.

The commands live as a commented `offsite_restic()` block at the bottom of `hermes-backup.sh`.
To enable: populate `/root/.hermes-backup.env` (repo password + Spaces keys — **never** in the
script or on a command line), uncomment the block and its call. It backs up the snapshot tree
plus `runtimes/secrets/`, `.config/hermes-hub/`, `/etc/caddy/Caddyfile`, and the `hermes-*`
systemd units. A weekly DO droplet snapshot is the coarse third layer.

## Restore drill (run once, then record the date)

For one Company/Personal runtime, end to end:

```bash
# 1. stop the container
sudo -u hermes docker stop hermes-<employee>-personal
# 2. restore state.db / config / skills from a snapshot dir (or `restic restore`)
#    into /home/hermes/runtimes/data/<employee>-personal/
# 3. ownership MUST be the subuid the rootless container maps to
sudo chown -R 109999:109999 /home/hermes/runtimes/data/<employee>-personal
# 4. start + verify
sudo -u hermes docker start hermes-<employee>-personal
curl -fsS http://127.0.0.1:<port>/health/detailed
sqlite3 .../state.db 'PRAGMA quick_check;'          # expect: ok
# then a real session_search query inside the runtime
```

Record the drill date so the `§16` checkbox (备份与恢复至少演练一次) can finally be ticked.

## release.sh — the three gates

`docs/AGENT_ACCESS.md §4` documents three deploy footguns, all bitten on 2026-08-06.
`release.sh` turns them into automatic checks:

1. **migration-ledger parity** — local `supabase/migrations` vs the remote applied ledger;
   any drift aborts before touching the droplet (an unapplied migration once 500'd `/connections`).
2. **env sourced before build** — the on-droplet build sources `hub-test.env` first, so
   `NEXT_PUBLIC_*` is inlined (a missing env once shipped a dead login button).
3. **post-deploy proof** — the worker's `ActiveEnterTimestamp` must be newer than its file
   mtime ("new code actually running"), then `smoke-test.py --chat` and `verify-boot.sh`.

It also prunes old releases (keep current + 2), drops the stray `.stray-rsync-20260806`
directory, appends `releases/DEPLOYS.log`, and posts a `:package: deploy` note to `#saad-ops`.
`verify-boot.sh` is installed by the reboot-survivability work; `release.sh` treats it as a
hard gate when present and warns if it is not yet installed.
