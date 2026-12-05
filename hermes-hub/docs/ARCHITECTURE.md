# Hermes Hub — Architecture

**Status:** updated 2026-08-11 against the current release branch.
**Audience:** anyone who needs the whole shape at once — including the Hermes runtime team.

Every claim below carries a confidence marker:

| Marker | Meaning |
|---|---|
| ✅ | Read in the code during this pass, or observed running |
| ⚠️ | Reported by an audit pass, not independently re-verified |
| ❓ | Not determinable from this repository — lives in the shipped `hermes-agent` image |

The pinned image is inspected both from a vendored worktree and from a clean
production-pin worktree. The Hub ships its session-chat changes as a narrow,
versioned `api_server.py` patch whose digest is part of the runtime image
identity. The updater applies and contract-checks that patch before a canary can
run. ❓ therefore means a behavior outside both this repository and that checked
runtime contract, not an unknowable black box.

The load-bearing findings are in [§6](#6-the-agent-model--read-this-one-carefully)
and [§7](#7-chat-and-job-execution): standing Agents are isolated profiles, Kanban
is the durable task scheduler/run source, and interactive dashboard turns use a
separate metadata-only command protocol. [§10](#10-remaining-boundaries-and-next-checks)
lists the boundaries that are intentionally still conservative.

---

## 1. What this is

Hermes Hub is an internal AI workspace for Hawala. Each employee gets a **private
agent runtime in its own container**, plus shared access to a company-wide brain.
The product promise is that a personal assistant can hold your real credentials
and act on your behalf, without your employer being able to read your workspace.

The architecture reflects that promise well at the isolation layer, and less well
above it. §9 is explicit about which is which.

## 2. Repositories and deployables ✅

One repo, several independently deployable services in different languages.

| Path | Language | What it is |
|---|---|---|
| `app/` `components/` `lib/` | TypeScript / Next.js 16 | The web Hub (App Router) |
| `runtime-worker/` | Python | Outbound job bridge, provisioner, connection broker |
| `browser-worker/` | Python | Browser automation worker (Docker) |
| `model-gateway/` | Python | Model routing gateway |
| `infra/` | compose + systemd + Caddy | Real deployment artifacts, not samples |
| `supabase/migrations/` | SQL | append-only schema, RLS and server RPCs |

Verification commands:

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

The repository CI additionally runs the runtime worker, model gateway, browser
worker, Hawala memory plugin, and ops bridge test suites from their own working
directories in isolated uv-managed Python 3.13 environments. The canonical
commands live in [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml).

## 3. Physical topology ✅

How one chat message travels:

```
Browser
  │  POST /api/hermes/chat
  ▼
Caddy (:80/:443)  ──►  Next.js (127.0.0.1:3001, hermes-hub-test.service)
  │
  ├─► Supabase ────────── authn + authz only. Returns an opaque runtime_id.
  │                       The message body never goes here.
  │
  ├─► runtime-targets.json  (mode 0600, on disk, re-read per message)
  │                          runtime_id ──► { base_url, api_key, profile }
  │
  ▼  POST http://127.0.0.1:<PORT>/p/<profile>/api/sessions/<id>/chat/stream
Personal agent container  (one per employee)
  │
  ▼  OPENAI_BASE_URL=http://model-gateway:8787/v1
model-gateway  ──►  codex-auth-broker  ──►  chatgpt.com
```

Two properties worth naming:

- **The Hub stores no messages.** ✅ Conversation state lives entirely inside the
  employee's container. Supabase holds identity, authorization, job metadata,
  and metadata-only browser command hashes/states/leases.
- **Routing is by opaque id.** ✅ Supabase authorizes a `runtime_id`; the mapping
  to a physical host/port lives in a 0600 file the Hub refuses to read if the
  permissions drift (`lib/hermes/runtime-target.ts:35`).

### Services on the droplet ✅

| systemd unit | Role |
|---|---|
| `caddy.service` | TLS + reverse proxy |
| `hermes-hub-test.service` | Next.js on `127.0.0.1:3001` |
| `hermes-runtime-worker.service` | Supabase → private runtimes outbound worker |
| `hermes-connection-broker.service` | OAuth/token broker, loopback `127.0.0.1:9121` |

Everything runs on a single DigitalOcean droplet (`hermes-pilot-01`, nyc3). ⚠️

## 4. Trust domains ✅

This is the strongest part of the system, and the part not to disturb.

There are **two independent trust domains**, and they are separated by defense in
depth rather than convention:

|  | Personal | Company |
|---|---|---|
| Container | one per employee | one shared |
| Docker network | separate | separate |
| Volume | separate | separate |
| Credentials | employee's own OAuth tokens | company-level config |
| Hub API surface | `app/api/personal/*` | `app/api/company-brain/*` |
| Library | `lib/hermes/personal-connections.ts` | `lib/hermes/company-integrations.ts` |

Enforcement, in order of strength:

1. **Container + network isolation.** ✅ `read_only`, `cap_drop: ALL`,
   `no-new-privileges`, disjoint Docker networks
   (`infra/runtime/compose.employee.yaml`).
2. **A continuous verifier.** ✅ `infra/runtime/audit-runtime-privacy.sh` asserts
   the networks are disjoint.
3. **RLS on all 52 tables.** ✅ No table is missing it.
4. **Column-level grants.** ✅ e.g. `grant update (status, error_code)` — the
   worker cannot write columns it has no business writing. This turns out to be
   load-bearing (see §6).
5. **A 0600 routing file** the Hub refuses to read if the mode drifts. ✅

> **Do not add a capability to one domain by reusing the other's broker.**
> The permission models differ.

## 5. Identity and authorization ✅

- Supabase Auth issues the session; `requireDashboardIdentity()`
  (`lib/hermes/dashboard-identity.ts`) resolves `{ userId, organizationId, … }`.
- `runtime_workspace_access` maps (user, workspace_mode) → `runtime_id`.
- Workers authenticate to Supabase as ordinary users with email/password ⚠️ and
  are scoped by RLS predicates like `private.runtime_worker_serves_runtime()`.
- A local preview mode exists (`lib/hermes/preview.ts`) that synthesizes an
  identity. ✅ It requires **three** independent conditions — no Supabase config,
  `NODE_ENV !== "production"`, and an explicit env flag — so a production build
  cannot enter it.

## 6. The agent model — read this one carefully

### What an agent actually is ✅

> **An agent is a Hermes profile inside the owner's personal container:**
> `/opt/data/profiles/<slug>/`, with its own SKILL.md, memory, `.env` and tool
> grant, registered into Supabase so the Hub can display and govern it.

It is not a separate container — an employee's agents share one container, one
filesystem and one runtime — but it *is* a separate identity: separate profile,
separate credentials, separate memory, and its own OS process when the Kanban
dispatcher spawns it. That separation is what makes "the news scout must not
hold the finance agent's credentials" true rather than promised.

> ⚠️ **Superseded reading.** This section previously said an agent was "a file
> inside the shared skills tree… not a profile", and that the Hub "can address
> profiles and never does". Both were true until profile-per-agent shipped on
> 2026-08-06/07. The authorities now are `agent_registry_mcp.py`
> (`profile_for_skill_path`), migration `20260806210000_agent_installation_profiles.sql`
> (`agent_installations.profile`), and `lib/hermes/runtime-target.ts`
> (`resolveAuthorizedAgentTarget`, which prefixes `/p/<profile>`). Agents built
> before the change keep the legacy shared-tree shape. They remain visible and
> manageable, but direct Agent chat now fails closed unless an installation has
> a real profile; legacy work must go through the default Saad or be migrated.

### How one gets built ✅

1. `/agents/new` seeds `HermesComposer` with the literal string `/create-agent`.
2. That streams to the employee's own container over loopback. Supabase is not
   involved in the conversation.
3. Inside, the skill `runtime-worker/skills/hawala/agent-builder/SKILL.md` drives:
   pick toolsets → write the SKILL.md via `skill_manage` → set a `cronjob` entry →
   call `register_agent` on the `hawala-hub` MCP sidecar.
4. The sidecar (`runtime-worker/agent_registry_mcp.py`) calls the Supabase RPC
   `register_runtime_agent_definition`, writing `agent_definitions` +
   `agent_versions` + `agent_installations` + a browser policy forced to disabled.

Registration is durable in Postgres. Runtime Kanban tasks and their execution
attempts are mirrored into `runtime_agent_tasks` and
`runtime_agent_task_runs`; runtime cron jobs are mirrored into
`runtime_agent_routines`. The old first-draft `public.agent_runs` table was
retired. What is deliberately *not* represented as a durable graph is an
interactive chat turn's internal tool/subagent tree; the browser command ledger
records one top-level turn only.

### Scheduler and task run history ✅

The source of truth for recurring work is the runtime's own cron scheduler. An
Agent routine creates a Kanban card; the embedded Kanban dispatcher claims it and
spawns the assigned profile. The outbound runtime worker reads both stores from
the private container and mirrors routines, tasks, attempts, events and
attachments into owner-scoped Supabase rows. That lets the Hub detect routine
drift and show real task/run state without making Postgres the execution engine.

### Profiles are the current isolation boundary

A Hermes **profile** is an entire `HERMES_HOME` directory:

```
~/.hermes/                        # default profile — the orchestrator
├── config.yaml
├── SOUL.md
├── memories/  skills/  sessions/
├── kanban.db                     # shared task board across profiles
└── profiles/
    ├── research/                 # each is a complete, independent home
    │   ├── config.yaml  .env  SOUL.md
    │   └── memories/  skills/  sessions/  cron/
    └── librarian/
        └── …
```

Profiles **do not implicitly share** memory, sessions, skills, config, or
`.env`. Cross-profile inputs must be explicit, read-only capabilities (for
example `skills.external_dirs`) or explicit artifacts, never implicit memory or
credential inheritance.

This is not hypothetical, and it is already in use in this deployment: ✅

- `runtime-worker/provision-pilot-runtimes.sh:70-71` copies skills from
  `profiles/hawala/skills` **and** `profiles/dashboard/skills`.
- `runtime-worker/runtime_storage_snapshot.py:18-40` snapshots
  `profiles/<name>/state.db`, `SOUL.md`, `config.yaml`, `memories/MEMORY.md`,
  `memories/USER.md`, and `sessions` — **per profile**.

So memory and sessions are per-profile, confirmed. And the Hub's routing already
carries the dimension:

```ts
// lib/hermes/runtime-client.ts:32
return target.profile ? `/p/${encodeURIComponent(target.profile)}${path}` : path;
```

The provisioner still writes `"profile": "default"` in the targets it emits —
that is the *workspace* target, and chat with My Saad rightly lands on the
default profile. ✅ **Agent chat no longer goes through it:**
`resolveAuthorizedAgentTarget` swaps in the agent's own profile from
`agent_installations.profile`, so a conversation with an Agent reaches that
Agent's own session store, memory and SOUL.

### Internet research baseline ✅

Agent Reach is installed as one release-pinned, read-only external skill at
`/opt/data/shared-skills/agent-reach`. The default Saad profile and every Agent
profile independently bind that exact directory plus the anonymous Exa MCP
endpoint. Agent Builder gives new profiles a usable context baseline
(`skills`, `web`, `file`, `terminal`) before adding role-specific toolsets; the
manifest is no longer the only record of those capabilities.

Routing is capability-first: a dedicated connected-service API wins for private
account data; public search and URL reads use structured Exa tools; logged-in or
interactive pages use the browser flow when that profile exposes it; configured
native `web_search`/`web_extract` gets one fallback attempt when the selected
backend fails. We deliberately do not
set `web.search_backend: exa`, because that is a separate API-key-backed native
provider and pinning it would break graceful fallback. Agent Reach never
installs packages, updates itself, or collects cookies from chat at runtime.

### Current versus legacy installations

| Concern | Current profile Agent | Legacy shared-tree Agent |
|---|---|---|
| Memory and sessions | isolated per profile | shared with the default Saad |
| Credentials and tool grants | profile-scoped | default-profile scope |
| Model and routine space | profile-scoped | default-profile scope |
| Handoff | shared Kanban + explicit artifacts | Kanban, but weaker identity boundary |
| Direct Agent chat | routed to `/p/<profile>` | rejected until migrated |

New Agent creation always takes the current column. The legacy shape is a
migration concern, not the architecture used for new installations.

### `delegate_task` is not the mechanism ✅

Verified by an earlier pass that read the shipped bundle
(`docs/plans/2026-08-06-hermes-native-agent-creation/findings.md:35`):

> `delegate_task` spawns child `AIAgent`s with isolated context and inherited
> toolsets. Children are **ephemeral — no persistent definition**.
> `DELEGATE_BLOCKED_TOOLS` strips `delegate_task`, `clarify`, `memory`,
> `send_message`, `cronjob` from children.

A child that cannot hold memory, cannot be scheduled, and has no persistent
definition cannot be a standing teammate. Delegation is already enabled in every
provisioned runtime (values and rationale in
`runtime_config_baseline.OPTIMIZED_BASELINE["delegation"]`:
`orchestrator_enabled: true`, `max_concurrent_children: 2`, `max_spawn_depth: 1`)
and is the right tool for the *other* case — a one-off subtask that returns to the
caller. The durable case is the board: `kanban_create --assignee <slug>` for a
single hand-off, `hermes kanban swarm` when the work needs parallel workers and
a verifier before the owner sees it.

**Two different things are both called "agent" in this product:**

| | Mechanism |
|---|---|
| Ephemeral subtask, result returns to the caller | `delegate_task` |
| Standing role with its own persona, model, tools, memory | **profile + Kanban** |

### Kanban — the scheduler and run ledger already exist ✅

**Verified in the pinned image.** `hermes-agent:1be70d6` (committed 2026-08-05)
contains `hermes_cli/kanban.py`, `hermes_cli/kanban_db.py`,
`gateway/kanban_watchers.py`, and `agent/kanban_stop.py`. Checked against the
public tree at that exact sha.

Kanban is a durable SQLite board at `~/.hermes/kanban.db`, **shared across every
profile** in a runtime home. Its shape (read from `kanban_db.py` at that sha):

| Table | Holds |
|---|---|
| `tasks` | id, title, body, **assignee** (profile name), status, priority, workspace kind/path, claim lock + TTL, `consecutive_failures`, `last_failure_error`, `last_heartbeat_at`, `current_run_id`, `model_override`, `skills`, `block_kind`, `block_recurrences` |
| `task_runs` | one row per attempt |
| `task_links` | `parent_id → child_id` dependency graph |
| `task_events` | append-only audit log of every transition |
| `task_comments`, `task_attachments` | durable notes and files (25 MB cap) |

Status flow: `triage → todo → ready → running → done`, plus `blocked` and
`archived`. A dispatcher loop (default 60s, embedded in the gateway) reclaims
stale claims and crashed workers, promotes `todo → ready` once parents are `done`,
atomically claims tasks, and **spawns the assigned profile as its own OS process**.

Workers drive it with a `kanban_*` toolset — `kanban_show`, `kanban_list`,
`kanban_create`, `kanban_link`, `kanban_complete`, `kanban_block`,
`kanban_unblock`, `kanban_heartbeat`, `kanban_comment`, `kanban_attach`. There is
also a CLI (`hermes kanban …`), a `/kanban` slash command, and an HTTP surface at
`/api/plugins/kanban/` including a WebSocket event stream.

**This closes two of the original audit gaps:**

- **"No scheduler exists"** — the runtime scheduler and Kanban dispatcher are
  the execution sources, and the worker mirrors both into the Hub.
- **"`agent_runs` has zero INSERTs"** — that first-draft table was retired. The
  current run mirror is `runtime_agent_task_runs`, sourced from Kanban. ✅

### Probed against the live pilot, 2026-08-06 ✅

Run inside `hermes-marlon-personal` on `hermes-pilot-01`:

| Check | Result |
|---|---|
| `hermes profile list` | works — **one profile, `default`**, model `gpt-5.6-sol` |
| `hermes kanban stats` | works — board live, all statuses 0 |
| config `kanban.dispatch_in_gateway` | `true`, 60s interval, `failure_limit: 2`, `auto_decompose: true` |
| `GET /api/sessions` | **401** — exists, needs auth (what the Hub uses) |
| `GET /api/plugins/kanban/board` | **404** |
| `GET /api/plugins` | **404** |

Two conclusions, both load-bearing:

1. **The dispatcher is already running in production.** Agents could be doing
   durable, restart-surviving work today; nothing creates tasks for it.
2. **There is no HTTP read surface for the board in a headless runtime.** The
   Kanban API is a desktop plugin (`apps/desktop/src/plugins/kanban/`). The Hub
   cannot read the board over HTTP.

`hermes kanban stats` also reports a **`scheduled`** status that does not appear
in the published documentation — taken from the running system.

### The correct integration is worker-mediated

`runtime-worker` already has docker access and already shells out to provisioning
scripts; `hermes kanban list --json` already works. Syncing the board into
Supabase on the worker's existing poll loop gives the Hub a normal table to query
The worker mirrors that ledger into `runtime_agent_task_runs`; the retired
`public.agent_runs` draft is not part of the current model.

## 7. Chat and job execution ✅

Two entry paths, both ultimately reaching the same container:

| Path | Trigger | Route |
|---|---|---|
| Dashboard chat | human | Streams **direct to loopback**, bypassing the job queue |
| Slack DM | human | Webhook → `runtime_jobs` row → worker claims → replies via `chat.postMessage` |

Everything else (provisioning, connection jobs, company config, browser sessions)
also flows through `runtime_jobs` and the single worker loop.

Dashboard chat has a separate metadata-only command ledger around its direct
HTTP stream. The browser first persists the exact request in an
organization+user-scoped IndexedDB envelope. The writer lock follows the stable
logical workspace/Agent target and session while the row snapshots the actual
runtime/profile. A rolling Hub heartbeat renews the lease; a lost or expired run
becomes `uncertain` and blocks same-scope work until the user inspects possible
external effects and acknowledges reconciliation.

The patched runtime registers session chat in `/v1/runs`, supplies the exact
persisted assistant row ID, and confirms Stop only after its executor returns.
A Hub-process restart can reconcile while that runtime process survives; a
runtime-process restart falls back to the uncertain/lease barrier. There is no
durable child ledger for runtime tools/subagents. See
[`CHAT_COMMAND_PROTOCOL.md`](CHAT_COMMAND_PROTOCOL.md).

Time-initiated work exists in runtime cron and is converted into durable Kanban
cards. Human dashboard actions, Slack events and worker-managed jobs are the
other entry paths. The runtime worker mirrors state and delivers completed or
blocked card outcomes back to the originating Slack thread when one exists; the
Hub also has an owner-scoped notifications rail. There is still no generic email
or web-push delivery service.

### SSE event contract ✅

The Hub↔runtime stream is already a typed envelope — worth knowing before adding
anything:

```
{ eventName, payload }
  assistant.delta      → append payload.delta
  assistant.completed  → content + ephemeral message_id + persisted_message_id
  run.completed        → non-Goal terminal success assertion
  run.failed           → terminal failure
  run.cancelled        → terminal cancellation
  tool.started         → payload.tool_name (shown as a spinner label only)
  error                → payload.message
```

Tool **results** never reach the Hub. Tool lifecycle metadata can be rendered,
but result content stays in the runtime. The persisted ID, not the ephemeral SSE
message ID, is the replay pointer. Terminal frames are runtime assertions, not
independent verification of an external effect.

## 8. Connectors and credentials ⚠️

| Connector | OAuth | Read | Write | Callable by the agent |
|---|---|---|---|---|
| Any Composio toolkit (personal) — Gmail, Calendar, Drive, Slack, GitHub, Linear, LinkedIn, … | Composio-managed, per-user, credential never on the runtime host | yes | held for a one-tap approval | yes, natively as MCP server `apps` (and the `app_tools.py` CLI) |
| Slack (personal, identity) | `openid profile email` only — identity, no API scope | no | outbound only, via a shared company bot token | no |
| Intercom (company) | static env token | yes | no, by design | yes (MCP) |
| GitHub (company) | OAuth + PAT | yes | no — read-only MCP endpoint | yes |
| Notion (company) | OAuth | yes | no — `search`/`fetch` only | yes |

**Personal app access is one path with one enforcement point, and that is the
whole point of the design.** ✅ The agent's only route outward is the
`personal_tool_gateway.py` sidecar, which holds the per-runtime broker bearer in
its *own* env and forwards to the composio-broker container. The agent reaches
that sidecar two equivalent ways: natively, as the MCP server `apps` registered
in its config.yaml (`mcp__apps__search/schema/accounts/execute`, served by the
sidecar's `/mcp`), and as the `app_tools.py` CLI in its skills tree — same
bearer, same four operations, same approval contract. The MCP registration is
what makes the connected apps *visible to the upstream agent as tools* (tool
list, `hermes tools`, tool_search) instead of a script it has to be told about.
The agent container never holds a provider token, and there is no second
execution route to bypass — the Google/PAT/hosted-MCP connectors that used to sit
beside this were removed rather than left dormant, because a dormant second path
is still a path.

The policy on the live path is `personal_composio_broker.py` (plus the gateway's
read of the same `policy-catalog.json`). `lib/composio/policy.ts` mirrors it for
the Hub's tests and reviews but is not on the execution path. Tools not in the
curated catalog fall back to a rule-based decision — a read verb reads,
everything else needs approval — so opening the full catalog never opens an
unapproved write. ⚠️

**Every write is a signed proposal.** ✅ The gateway writes a proposal carrying a
sha256 digest over the canonical call, the owner approves those exact bytes in the
Hub, and the nonce is consumed *before* execution — an approved email sends at
most once even if the call then fails. A 30-minute TTL bounds it, and any edit
between proposal and execution changes the digest and is refused.

Composio credentials are held by the broker container, never placed in agent
context, and never written to chat history. ✅

**Owner-supplied keys are a separate case, and the Personal contract now accepts
them.** ✅ A Personal Container has exactly one authorized reader, and a chat body
never reaches Supabase — `app/api/hermes/chat/route.ts` streams it over loopback
straight into the container, which `test_runtime_job_privacy.py` pins down. So a
key the owner pastes is already inside their own trust boundary, and refusing it
bought no privacy while costing every non-OAuth connector. The contract written
by `write_personal_profile()` lets the Agent take such a key, store it in the
credential store, and use it. What did not move is the direction of travel:

| Boundary | Rule |
|---|---|
| Owner → their own container | credential accepted, stored under `/opt/data` |
| Container → Company Brain, publish, share, Kanban, outbound message | never |
| Owner → account **password** | still refused; use OAuth via **Connections** |
| Company Brain | unchanged — `redact_secrets` stays pinned `true` |

`lib/hermes/redaction.ts` is untouched: it guards the share/publish path, where
content reaches a second person, which is a different boundary from this one.

## 9. Implementation status — honest matrix

The infrastructure layer is materially stronger than the product layer. Both
statements below are true at the same time, and conflating them causes bad
planning.

| Area | Built | Missing |
|---|---|---|
| Runtime isolation | container, network, volume, RLS, verifier ✅ | multi-host placement and runtime-process-durable chat run registry ⚠️ |
| Chat | streaming, history, images, deep links, exact same-ID recovery, acknowledged Stop ✅ | durable per-child/tool run graph; reattach after runtime-process restart ⚠️ |
| Agents | profile isolation, registration/versioning/sharing, real routines, Kanban tasks and run mirror ✅ | legacy shared-tree migration; interactive child-run telemetry ⚠️ |
| Connectors | real OAuth, scoped tokens, broker, signed Google write approvals ✅ | broader structured write approvals for remote MCP actions ⚠️ |
| Company Brain | operator-gated bootstrap/review/release worker, active knowledge search and read-only Company Base distribution ✅ | richer evaluation/retrieval observability and live cache-reload verification ⚠️ |
| Approvals | browser policy plus signed Gmail/Calendar proposals ✅ | a general structured-action approval protocol ⚠️ |
| Audit | RLS, column grants, command/task transition events ✅ | uniformly enforced coverage for every mutating route ⚠️ |
| Observability | status/activity/runtime insights/notifications ✅ | centralized error tracking, distributed traces and production SLO alerts ⚠️ |

### Capacity ⚠️

Per employee: 3 containers, ~1.5 GB committed. Provisioning is globally
serialized behind one flock and one single-threaded worker. The loopback port
pool caps at 600, and `host_ref` is hard-coded to a single host — there is no
scheduler.

**Practical ceiling: roughly 10–20 employees.** 50 is an OOM; 500 is a rewrite.

## 10. Remaining boundaries and next checks

The profile and Kanban migrations have shipped. The remaining work is narrower
and should not be confused with a request to rewrite either system.

1. **Runtime-process restart.** Session chat runs are registered in the runtime's
   in-memory `/v1/runs` registry. A Hub restart can reconcile them; a runtime
   process restart cannot. The command stays `uncertain` until the safety window
   and explicit review rather than pretending to reattach.
2. **Interactive child ledger.** The top-level dashboard command is durable, but
   tool and delegated-child identities are not persisted as a parent/child graph.
   Add this only when the runtime emits stable root/parent/child IDs and terminal
   states.
3. **Legacy Agent migration.** Shared-tree installations remain manageable but
   cannot enter direct profile-scoped chat. Rebuild or explicitly migrate them;
   never silently route them to `default`.
4. **`terminal.home_mode`.** Hermes profiles isolate *Hermes'*
   state — config, memory, skills, sessions, cron, gateway — but external CLIs on
   the host still share the OS `HOME` by default, so `git`, `ssh`, and `gh`
   credentials remain common unless `terminal.home_mode profile` is set.
   For Hawala this is a real question, not a nicety: the whole point of
   per-profile isolation is that a news-scout agent should not be able to reach a
   finance agent's credentials **inside the same employee's container**.
5. **Real staging races.** Embedded PGlite proves SQL behavior and ACLs, but the
   release gate must still exercise two independent PostgreSQL connections,
   claim→Stop timing, compression, Hub restart and runtime restart. The exact
   matrix is in [`STAGING_RUNBOOK.md`](STAGING_RUNBOOK.md).
6. **Runtime-first rollout.** Deploy the digest-tagged runtime capability across
   a converged fleet before flipping the Hub release. Mixed fleets and an absent
   current-image manifest fail closed; see
   [`RUNTIME_IMAGE_ROLLOUT.md`](../infra/runtime/RUNTIME_IMAGE_ROLLOUT.md).

## 11. Conventions

- **Migrations are append-only.** Once committed, never edited; changes go in a
  new file.
- **`infra/` holds real deployment config**, not templates. `.env.example` is the
  template.
- **Secrets go in `.env`**, never in code and never on a command line.
- **Next.js 16 differs from most training data.** Read
  `node_modules/next/dist/docs/` before writing Next code; see `AGENTS.md`.
- Python side uses stdlib `unittest`, not pytest. Only dependency: PyYAML.

## 12. How this document was produced

Written from a full-repo pass on 2026-08-06 and updated on 2026-08-11 with
adversarial browser, Hub, Supabase, runtime and release-chain reviews. The update
also applied the runtime patch to a fresh production-pin worktree and ran the
repository's Web, embedded-Postgres and Python suites.

Two audit findings were **refuted** on re-check and are not repeated above:

- A claimed multi-user breakage from querying `personal_agent_setups` by
  `organization_id` alone — RLS scopes the select to `user_id = auth.uid()`, so
  `.maybeSingle()` sees exactly one row. Fragile, not broken.
- A claimed "two env vars from a total auth bypass" in preview mode — the guard is
  three conditions including a direct `NODE_ENV` check.

Anything still marked ⚠️ carries audit-level confidence only and should be
re-verified before it drives an irreversible decision.
