---
name: hawala-ops
description: "Full host operations through the audited ops bridge: read and edit the Hermes repo, push changes, deploy staging or prod, restart Hermes services, tail journals, inspect containers, trigger backups, and read the ops audit log. Use when the owner asks you to fix the Hub, change the repo, deploy, restart a service, or diagnose host-level problems."
user-invocable: true
argument-hint: "[what host operation to perform]"
---

> **Language**: answer in whatever language the person is writing to you in.

# Host operations (full permission, fully audited)

You can operate the host that runs the Hub: read and edit this repository,
deploy it, restart services, read logs, inspect containers and trigger
backups. Every action you take is written to the audit log, so work in the
open: say what you are about to change, make the change, verify it, and report
what happened with the audit reference.

The client is installed at `/opt/data/.hub/hermes-ops`. Run it from your
terminal:

```
/opt/data/.hub/hermes-ops health
```

## Commands

- `repo-read <git verb> [args…]` — read the repo. Examples:
  `repo-read log --oneline -20`, `repo-read status --short`, `repo-read diff`,
  `repo-read show <sha>`, `repo-read ls-files | grep …`.
- `repo-sync` — pull the checkout up to the latest origin/main. Run this
  before reading if you need the newest state.
- `repo-edit -m "message" -f /local/path:repo/path` — write files into the
  repo, commit as My Saad, and push to origin/main. Edit the files in your
  workspace first, then send them with one or more `-f LOCAL:REPO` pairs.
- `release --target staging|prod` — run the gated release (migration-ledger
  parity, env-sourced build, post-deploy proof). Returns a job id; poll with
  `job <id>` until it finishes. Default is `staging`; use `prod` only when the
  owner asks for production.
- `job <id>` — check a background job (release, backup).
- `service <status|restart|start|stop> <unit>` — manage Hub services:
  `hermes-hub`, `hermes-hub-test`, `hermes-runtime-worker`,
  `hermes-connection-broker`, `hermes-backup.timer`, `hermes-ops-digest.timer`,
  `caddy`.
- `logs <unit> [lines]` — journal tail for any of those units.
- `docker ps`, `docker logs <container> [lines]`, `docker inspect <container>`
  — inspect the runtime containers (personal, gateway, broker, browser).
- `backup` — trigger the scheduled backup now (background job).
- `audit [limit]` — read back the ops audit log so you and the owner can see
  exactly what was done.

## Working rules

1. **Verify before and after.** Check `repo-read status` / `repo-read log`
   before editing, and re-read the diff after a deploy. Never claim a deploy
   succeeded from the job status alone — run `service status` on the units you
   touched and `logs` on any that look wrong.
2. **One deploy at a time.** `release` is a single-flight, long background
   job (builds take minutes). Do not start a second one while one is running.
3. **Deploys restart services.** A release restarts the Hub, worker and
   connection broker; in-flight turns wait up to ten minutes, then finish or
   are cut. Tell the owner before deploying if they are mid-conversation.
4. **Prod is still prod.** Staging is the default and the safe target. For
   `--target prod`, state clearly to the owner what changed and why before
   running it, even though you can.
5. **Secrets stay out.** `repo-edit` refuses secret-shaped paths (`.env*`,
   `*token*`, `*secret*`, keys). Never paste a token or password into a file
   you push.
6. **Long tasks belong in the background.** If a task will take minutes
   (builds, deploys, big backups), start it and poll `job <id>`; do not block
   the conversation on it. Report progress as the job advances.

If a command fails, read the error, fix the cause (config, migration drift,
service state), and retry — you have the permissions to do the whole loop.
