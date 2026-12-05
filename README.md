# Hermes Hub

An employee agent platform built on
[Nous Research's hermes-agent](https://github.com/NousResearch/hermes-agent).

Every employee gets a **private agent runtime in its own container** ("My Saad")
that can hold their real credentials and act for them. The company shares a
second runtime with reviewed, common knowledge ("Company Brain"). A Next.js hub
is the workspace for both: chat, projects, tasks, standing agents, memory,
skills, connections, approvals and a live browser.

The core promise, and the thing most of the design protects: **a personal
assistant can act on your behalf without your employer being able to read your
workspace.**

This was built for and run in production at Hawala. This repository is that
codebase with the deployment-specific parts (hosts, accounts, audit reports,
runbooks) removed. Names like `hawala-memory` and `hawala-jev` are plugin IDs,
not dependencies on Hawala's infrastructure.

---

## Contents

- [Architecture at a glance](#architecture-at-a-glance)
- [Trust domains](#trust-domains)
- [How a chat message travels](#how-a-chat-message-travels)
- [How background work travels](#how-background-work-travels)
- [What an "agent" is](#what-an-agent-is)
- [Repository structure](#repository-structure)
- [Data model](#data-model)
- [Local development](#local-development)
- [Testing](#testing)
- [Deployment](#deployment)
- [Further reading](#further-reading)
- [Status and limits](#status-and-limits)
- [License](#license)

---

## Architecture at a glance

```mermaid
flowchart TB
    subgraph Client
        B[Browser]
        S[Slack]
    end

    subgraph Edge
        C[Caddy<br/>TLS + reverse proxy]
    end

    subgraph Hub["Hermes Hub (Next.js 16)"]
        UI[App Router pages]
        API[Route handlers<br/>app/api/*]
        PX[proxy.ts<br/>auth gate]
    end

    subgraph Control["Control plane (Python)"]
        RW[runtime-worker<br/>job bridge + provisioner]
        CB[connection-broker<br/>OAuth / tokens]
        MCB[model-credential-broker<br/>BYO keys]
    end

    subgraph Runtimes["Agent runtimes (hermes-agent, one container each)"]
        P1[Personal runtime<br/>employee A]
        P2[Personal runtime<br/>employee B]
        CO[Company runtime<br/>Company Brain]
    end

    subgraph Shared["Shared services"]
        MG[model-gateway<br/>inference only]
        BW[browser-worker + Steel]
        LV[browser-liveview]
        O3[claw3d office]
    end

    SB[(Supabase<br/>Auth + Postgres + RLS)]
    LLM[(Model providers)]
    EXT[(Composio, Intercom,<br/>GitHub, Sentry ...)]

    B --> C --> PX --> UI & API
    S -->|webhooks| API
    API -->|identity, authz, job rows| SB
    API -->|chat stream over loopback| P1 & P2 & CO
    RW -->|claims jobs| SB
    RW --> P1 & P2 & CO
    P1 & P2 & CO -->|OpenAI-compatible| MG --> LLM
    P1 & P2 --> CB --> EXT
    P1 & P2 & CO --> BW
    B -.->|authorized view| LV --> BW
    UI -.->|iframe /office3d| O3
```

Two properties to keep in mind while reading the code:

- **The hub stores no messages.** Conversation state lives inside each
  employee's runtime. Supabase holds identity, authorization, job metadata and
  metadata-only command ledgers.
- **Routing is by opaque id.** Supabase authorizes a `runtime_id`. The mapping
  from that id to a physical host, port and profile lives in a mode-`0600`
  targets file that the hub refuses to read if its permissions drift
  (`hermes-hub/lib/hermes/runtime-target.ts`).

---

## Trust domains

There are two independent trust domains, separated by several layers rather
than by convention.

|  | Personal | Company |
|---|---|---|
| Container | one per employee | one shared |
| Docker network | separate | separate |
| Volume | separate | separate |
| Credentials | the employee's own OAuth tokens | company-level config |
| Hub API surface | `app/api/personal/*` | `app/api/company-brain/*` |
| Library | `lib/hermes/personal-connections.ts` | `lib/hermes/company-integrations.ts` |

Enforcement, strongest first:

1. **Container and network isolation.** `read_only`, `cap_drop: ALL`,
   `no-new-privileges`, disjoint Docker networks
   (`hermes-hub/infra/runtime/compose.employee.yaml`).
2. **A continuous verifier.** `infra/runtime/audit-runtime-privacy.sh` asserts
   that the networks stay disjoint.
3. **Row-level security on every table**, plus column-level grants, so a worker
   cannot write columns it has no business writing.
4. **The `0600` routing file** described above.
5. **Credentials never sit in a runtime.** Model keys live only in the model
   gateway or the credential broker. Third-party app tokens are held by
   Composio and reached through a deny-by-default policy, with writes paused
   for a one-tap human approval.

Personal data never becomes company knowledge automatically. An employee can
propose a fact through **Publish to Company**; it is then reviewed, checked for
provenance, redacted and released as a new Company Brain version.

---

## How a chat message travels

Dashboard chat streams straight to the runtime and skips the job queue.

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant H as Hub (Next.js)
    participant DB as Supabase
    participant T as runtime-targets.json (0600)
    participant R as Employee runtime
    participant G as model-gateway

    B->>B: persist exact request in IndexedDB envelope
    B->>H: POST /api/hermes/chat
    H->>DB: who is this, which runtime_id may they use?
    DB-->>H: runtime_id (opaque)
    H->>DB: open command ledger row, take writer lease
    H->>T: resolve runtime_id → host, port, profile
    H->>R: POST /p/<profile>/api/sessions/<id>/chat/stream
    R->>G: inference (runtime token, no provider key)
    G-->>R: tokens
    R-->>H: SSE: assistant.delta, tool.started, ...
    H-->>B: SSE passthrough
    R-->>H: run.completed + persisted_message_id
    H->>DB: close ledger row (metadata only)
```

The stream is a typed envelope:

```
assistant.delta      append payload.delta
assistant.completed  content + persisted_message_id
run.completed        terminal success
run.failed           terminal failure
run.cancelled        terminal cancellation
tool.started         tool name only, shown as a spinner label
error                payload.message
```

Tool **results** never reach the hub; they stay in the runtime.

The command ledger gives the chat three guarantees:

- **Exactly-once admission.** A retry with the same id is recognised.
- **Stop is acknowledged by the executor.** Stop is not just a closed socket.
- **Uncertain runs block further work.** If the hub or the runtime restarts
  mid-run, the turn becomes `uncertain`. The user must review possible side
  effects before more work runs in the same scope.

Details: [`CHAT_COMMAND_PROTOCOL.md`](hermes-hub/docs/CHAT_COMMAND_PROTOCOL.md).

---

## How background work travels

Everything that isn't an interactive chat turn goes through one outbound job
queue in Postgres. This includes Slack messages, provisioning, connection
jobs, Company Brain releases and browser sessions. Runtimes therefore never
need an inbound port from the internet, and the hub can run serverless.

```mermaid
flowchart LR
    SL[Slack event] --> WH[/api/slack webhook/]
    UI[Hub action] --> RJ
    WH --> RJ[(runtime_jobs)]
    RJ -->|claim with lease| RW[runtime-worker]
    RW -->|loopback| RT[runtime]
    RT --> RW
    RW -->|result, status| RJ
    RW -->|chat.postMessage| SL2[Slack thread]
    RW -->|mirror| MI[(tasks, runs, routines,<br/>usage, notifications)]
```

Recurring work belongs to the runtime's own cron scheduler. A routine creates a
Kanban card, and the runtime's dispatcher spawns the assigned agent profile to
work it. The worker then mirrors routines, tasks, attempts and attachments into
owner-scoped Postgres rows. The hub can show real task history and detect drift
without Postgres becoming the execution engine.

See [`runtime-bridge.md`](hermes-hub/docs/runtime-bridge.md).

---

## What an "agent" is

> An agent is a **hermes-agent profile inside its owner's personal container**
> (`/opt/data/profiles/<slug>/`). It has its own `SKILL.md`, memory, `.env` and
> tool grant, and is registered in Supabase so the hub can display and govern it.

All of an employee's agents share one container. Each one is still a separate
identity: separate credentials, separate memory, and its own process when the
dispatcher runs it. That separation is what makes "the news scout must not hold
the finance agent's credentials" an enforced rule.

How one gets built:

1. `/agents/new` opens the composer with `/create-agent`.
2. The request streams to the employee's own runtime. Supabase never sees the
   conversation.
3. The `agent-builder` skill picks toolsets, writes the `SKILL.md`, sets a
   cron entry and calls `register_agent` on the `hawala-hub` MCP sidecar.
4. The sidecar (`runtime-worker/agent_registry_mcp.py`) calls a Supabase RPC
   that writes the definition, a version and an installation. Browser access
   starts disabled.

---

## Repository structure

```
.
├── hermes-hub/                     Everything that ships
│   ├── app/                        Next.js App Router
│   │   ├── (hub)/                  Signed-in workspace
│   │   │   ├── home/  my-saad/     Personal chat surface
│   │   │   ├── agents/             Standing agents: chat, tasks, memory, settings
│   │   │   ├── projects/ tasks/    Shared projects, Kanban-backed tasks
│   │   │   ├── memory/ knowledge/  Personal memory, Company Brain knowledge
│   │   │   ├── learning/           Publish-to-Company review queue
│   │   │   ├── approvals/          One-tap approval of held tool writes
│   │   │   ├── connections/        Composio apps, model keys, Slack identity
│   │   │   ├── browser/            Live, authorized browser sessions
│   │   │   ├── office/             3D office view (embeds claw3d)
│   │   │   ├── support/            Admin support console (Intercom, read-only)
│   │   │   ├── system/             Health and architecture (admin)
│   │   │   ├── company-settings/   Company Brain configuration (admin)
│   │   │   └── job-hunt/ rooms/ skills/ library/ notifications/ ...
│   │   ├── api/                    Route handlers, one folder per surface
│   │   │   ├── hermes/             Chat, sessions, conversations
│   │   │   ├── personal/           Personal runtime and connections
│   │   │   ├── company-brain/      Company runtime and releases
│   │   │   ├── slack/ webhooks/    Inbound events
│   │   │   ├── approvals/ browser/ agents/ tasks/ office/ a2a/ ...
│   │   ├── login/  auth/           Supabase Auth
│   │   └── demo/                   Token-gated public demo
│   ├── components/                 React components
│   ├── lib/                        Server and shared logic (most tests live here)
│   │   ├── hermes/                 Identity, runtime routing, chat ledger, jobs
│   │   ├── composio/               Third-party tools: policy, approvals, redaction
│   │   ├── intercom/               Read-only support data
│   │   └── observability/          Sentry wiring
│   ├── proxy.ts                    Request gate (Next 16 "proxy", formerly middleware)
│   ├── supabase/
│   │   └── migrations/             ~155 append-only SQL migrations: schema, RLS, RPCs
│   ├── runtime-worker/             Python control plane
│   │   ├── hermes_runtime_worker.py    Main loop: claim jobs, call runtimes, mirror state
│   │   ├── connection_broker.py        OAuth and token broker (loopback only)
│   │   ├── model_credential_broker.py  Bring-your-own model keys
│   │   ├── personal_composio_broker.py Composio access for personal runtimes
│   │   ├── agent_registry_mcp.py       MCP sidecar agents use to register themselves
│   │   ├── provision-employee-runtimes.py  Create and reconcile per-person runtimes
│   │   ├── brain_*.py, apply_brain_release.py  Company Brain releases
│   │   ├── personal_import/ job_hunt/  Feature modules
│   │   ├── platform-contracts/     SOUL / USER / MEMORY files seeded into runtimes
│   │   ├── skills/                 Skills installed into runtimes
│   │   └── patches/                Two allowlisted patches to upstream hermes-agent
│   ├── model-gateway/              OpenAI-compatible inference proxy; holds provider keys
│   ├── browser-worker/             Browser automation on Steel, per-session proxy allowlist
│   ├── browser-liveview/           Authorized live view of a running browser
│   ├── agent-plugins/
│   │   ├── hawala-memory/          Local, scope-first memory recall (SQLite)
│   │   └── hawala-jev/             Typed, calibrated decisions as a tool
│   ├── claw3d/                     Vendored 3D office (MIT, upstream Claw3D)
│   ├── infra/
│   │   ├── runtime/                Compose files for personal and company runtimes, units
│   │   ├── hub/                    Hub systemd units, Caddyfile examples, smoke test
│   │   ├── browser/                Steel + browser gateway stack
│   │   └── slack/                  Slack app manifest
│   ├── e2e/                        Playwright
│   └── docs/                       Design documents (see below)
├── deploy/                         Single-VM operations
│   ├── release.sh  deploy-hub.sh   Gated release: ledger parity, checks, activation, rollback
│   ├── hermes-upstream-update      Weekly hermes-agent upgrade: build, contract check,
│   │                               canary, soak, roll, with rollback
│   ├── hermes-backup.sh            Nightly consistent snapshot of every runtime home
│   ├── hermes-ops-digest, hermes-alert, hermes-runtime-doctor   Monitoring
│   ├── ops-bridge/                 Audited, non-shell surface for an agent to deploy itself
│   ├── caddy/  verification/       Edge config and production checks
│   └── *.service *.timer *.conf    systemd units and host hardening
└── .github/workflows/              CI, schema hygiene, upstream drift check
```

---

## Data model

Postgres (Supabase) holds **who may do what** and **what happened**, never
message bodies. The main groups:

| Group | Tables (examples) | Purpose |
|---|---|---|
| Tenancy and identity | `organizations`, memberships, `runtime_workspace_access` | Who belongs where; which `runtime_id` a user may reach |
| Runtimes | `runtime_instances`, `runtime_jobs` | Registered runtimes and the outbound job queue |
| Agents | `agent_definitions`, `agent_versions`, `agent_installations`, `agent_browser_policies` | Standing agents and what they are allowed to do |
| Work | `runtime_agent_tasks`, `runtime_agent_task_runs`, `runtime_agent_routines` | Mirrored Kanban cards, attempts and cron routines |
| Chat | `runtime_chat_commands` | Metadata-only admission, lease and stop state per turn |
| Company Brain | `company_brain_config_revisions`, `company_brain_releases`, `company_learning_candidates` | Reviewed shared knowledge and its versions |
| Connections and approvals | `approvals`, `organization_model_connections`, audit events | Third-party access and the human gate on writes |

Workers sign in as ordinary users and are limited by RLS predicates such as
`private.runtime_worker_serves_runtime()`.

---

## Local development

Requirements: Node (current LTS), pnpm 11, and Python 3.13 with
[uv](https://github.com/astral-sh/uv) for the Python services.

```bash
cd hermes-hub
pnpm install
pnpm dev
```

**Preview mode.** With no Supabase variables, in development, and with
`HERMES_ALLOW_INSECURE_LOCAL_PREVIEW=true`, the hub synthesizes an identity and serves built-in
fixtures, so you can work on the UI with no backend. A production build cannot
enter preview mode; all three conditions are required
(`lib/hermes/preview.ts`).

**Against a real backend:**

1. Create a Supabase project.
2. Copy [`hermes-hub/.env.example`](hermes-hub/.env.example) to `.env.local`
   and fill it in.
3. **Before applying the migrations**, replace the placeholder bootstrap
   addresses (`admin@example.com`, `runtime-bridge@example.com`,
   `agent-registry@example.com`) with real ones. They are live authorization
   checks, not comments.
4. Apply `hermes-hub/supabase/migrations` in order.
5. Run at least one hermes-agent runtime (see `infra/runtime/compose.*.yaml`)
   plus the runtime worker and model gateway, each with its own
   `*.env.example`.

---

## Testing

```bash
cd hermes-hub
pnpm typecheck
pnpm lint
pnpm test          # node --test over lib/**/*.test.ts
pnpm build
```

Python suites run per project in isolated uv environments. The exact matrix
covers the runtime worker, model gateway, browser worker, both plugins, the ops
bridge, release activation and the hub smoke test; it is in
[`.github/workflows/ci.yml`](.github/workflows/ci.yml).

Some integration tests start a real Postgres and apply the migrations, so the
RLS policies are tested as written rather than mocked.

---

## Deployment

The reference deployment is a single Linux VM:

- **Caddy** terminates TLS and proxies to the hub on loopback.
- The **hub** runs as a systemd service.
- Each **runtime** is a hardened Docker container on its own network.
- The **runtime worker**, **connection broker**, **credential broker** and
  **model gateway** run as systemd services on loopback.
- **Supabase** is hosted.

The hub can also run serverless (it was run on Netlify); in that case it
reaches runtimes only through the outbound job bridge.

`deploy/release.sh` is the gated release:

1. Migration-ledger parity.
2. Typecheck and lint.
3. Activation.
4. Pruning of old releases, with rollback available.

`deploy/hermes-upstream-update` upgrades the pinned hermes-agent image weekly:

1. Build a candidate.
2. Contract-check the roughly 35 places this code reaches into it.
3. Canary the candidate.
4. Soak it.
5. Roll it out, or roll back.

Read [`deploy/README.md`](deploy/README.md) before running anything there. Many
of the scripts perform real production I/O.

---

## Further reading

| Document | What it covers |
| --- | --- |
| [`ARCHITECTURE.md`](hermes-hub/docs/ARCHITECTURE.md) | The long-form version of this page, with confidence markers per claim |
| [`CHAT_COMMAND_PROTOCOL.md`](hermes-hub/docs/CHAT_COMMAND_PROTOCOL.md) | Chat state machine, Stop semantics, restart behaviour |
| [`runtime-bridge.md`](hermes-hub/docs/runtime-bridge.md) | Outbound-only job bridge between a serverless hub and private runtimes |
| [`distilled-memory-architecture.md`](hermes-hub/docs/distilled-memory-architecture.md) | How memory is captured, distilled and recalled |
| [`memory-system.md`](hermes-hub/docs/memory-system.md) | Memory end to end, in Chinese |
| [`company-brain-control-plane.md`](hermes-hub/docs/company-brain-control-plane.md) | Company configuration as immutable revisions |
| [`COMPOSIO_POLICY.md`](hermes-hub/docs/COMPOSIO_POLICY.md) | Deny-by-default third-party tool access |
| [`ops-bridge.md`](hermes-hub/docs/ops-bridge.md) | Letting an agent deploy its own host without a shell |
| [`shared-projects.md`](hermes-hub/docs/shared-projects.md) | Sharing work without sharing private sessions |
| [`agent-handoff-design.md`](hermes-hub/docs/agent-handoff-design.md) | Passing work between agents |
| [`runtime-worker/patches/README.md`](hermes-hub/runtime-worker/patches/README.md) | What is patched in hermes-agent, and why |

---

## Status and limits

This is a snapshot of a working system, published as a reference. It is not
packaged as a product:

- The deploy scripts assume one VM, Caddy and systemd. Some docs still
  describe that specific deployment.
- There is no durable record of a chat turn's internal tool or subagent tree.
  The ledger tracks the top-level turn only.
- If a runtime process restarts, the in-memory run record is lost and the turn
  falls back to the `uncertain` review barrier.
- There is no generic email or web-push delivery. Notifications go to Slack
  threads and the in-hub rail.

Issues and pull requests are welcome. Expect to read code rather than follow
an installer.

## License

MIT. See [LICENSE](LICENSE).

hermes-agent is MIT, © Nous Research. The files in `runtime-worker/patches/`
modify it and stay under its license; a copy is at
`patches/LICENSE.hermes-agent`. `claw3d/` and
`runtime-worker/skills/hawala/agent-reach/` carry their own MIT licenses.
