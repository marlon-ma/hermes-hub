# Hermes Runtime Bridge

The production Hub and runtime containers run on the same DigitalOcean host.

```text
Browser
  -> HTTPS / Caddy
  -> Hermes Hub on 127.0.0.1:3000
     -> Supabase Auth: verify user
     -> Supabase control plane: resolve opaque runtime_id only
     -> private mode-0600 target file: runtime_id -> loopback port + API key
  -> exact Hermes runtime on 127.0.0.1:PORT
  -> that runtime's own session store and Docker volume
```

## Privacy boundary

Dashboard chat input, output, SSE events, and conversation history do not use
`runtime_jobs` or `runtime_job_events`. Supabase retains identity,
organization membership, workspace access, runtime health/control metadata,
and the opaque `runtime_id`; it does not receive the dashboard conversation
body.

Company and personal workspaces may resolve to different runtime IDs. Personal
runtime IDs resolve to per-user containers. Company runtimes can be shared, so
Hub session IDs contain a one-way user hash and all history reads enforce that
exact prefix before returning a session.

The legacy queue tables remain temporarily for server-side external channel
adapters. Authenticated dashboard users no longer have an insert policy, and
the old job polling HTTP endpoint returns `410 Gone`.

Personal Google Workspace and Company GitHub/Notion/Intercom controls follow
the same privacy boundary. After authorization, the Hub sends one synchronous
request to an authenticated loopback broker. The broker maps the authorized
opaque runtime ID through the private target file and executes an allowlisted
helper in that exact Docker container. OAuth codes and manual provider tokens
exist only in Hub/Broker process memory during the request. Persistent tokens
and account metadata are mode-0600 files in that runtime's `/opt/data` volume.

The dashboard never inserts or polls `runtime_connection_jobs` or
`company_integration_jobs`. Migration
`20260806064940_remove_dashboard_connection_job_access.sql` revokes the old
dashboard policies and scrubs historical request/result payloads. The retired
job endpoints return `410 Gone`.

## Network boundary

- Public: Caddy on TCP 80/443.
- Host-only: Next.js on `127.0.0.1:3000`.
- Host-only: Connection Broker on `127.0.0.1:9121`.
- Host-only: each Hermes runtime on a distinct `127.0.0.1` port.
- Docker-internal only: the Agent registry sidecar, `agent-registry:8791`,
  reachable from its own Personal runtime and nothing else. No host port.
- Private file: `HERMES_RUNTIME_TARGETS_FILE`, owned by `hermes`, mode 0600.

Never expose runtime ports publicly. Never prefix runtime secrets with
`NEXT_PUBLIC_`.

## Agent registry (`hawala-hub` MCP)

Everything above is Hub → runtime. Agent registration is the one path that runs
the other way: Hermes builds a private Agent inside a Personal runtime and needs
to make it visible in the Hub.

It does **not** get a credential to do that. The runtime container is
`read_only` with `cap_drop: ALL`, so registration goes through a sidecar
(`personal-agent-registry`, `runtime-worker/agent_registry_mcp.py`) that holds
the Supabase registrar account and is pinned by its own environment to exactly
one runtime. `HERMES_AGENT_REGISTRY_RUNTIME_ID` is never a tool argument, so a
confused or compromised model cannot register into another employee's runtime.

Runtime config (`config.yaml`, seeded by `provision-employee-runtimes.py`,
backfilled by `ensure-personal-agent-builder.py`):

```yaml
mcp_servers:
  hawala-hub:
    url: http://agent-registry:8791/mcp
    enabled: true
    connect_timeout: 30.0
```

| Tool | Effect |
|---|---|
| `register_agent` | Upserts `agent_definitions` + a new `agent_versions` row + `agent_installations`, via `public.register_runtime_agent_definition` |
| `update_agent` | Same call; publishes a new version under the existing slug |
| `list_agents` | Agents registered for this runtime, with manifests |
| `retire_agent` | Archives the definition and its installation |

Manifest contract (`agent_versions.manifest`, validated in SQL by
`private.validate_agent_manifest` and in Python before the call):

```json
{
  "schema_version": 1,
  "slug": "fintech-digest",
  "skill_path": "/opt/data/skills/agents/fintech-digest/SKILL.md",
  "toolsets": ["web", "x_search", "cronjob"],
  "cron": {"expression": "0 9 * * 1-5", "timezone": "Europe/Berlin"},
  "allowed_domains": ["reddit.com", "x.com"],
  "surfaces": ["dashboard"]
}
```

Registration is idempotent: the same slug updates the same definition, and an
unchanged instructions+manifest digest reuses the existing version rather than
creating a duplicate. Agents that use `browser` are registered at action level
0 — read-only — regardless of what Hermes asks for; raising it is the owner's
decision from the Hub.

The Hub learns about new agents by polling `GET /api/agents/recent?since=`,
not by parsing the chat transcript.

Supabase authorisation lives in
`supabase/migrations/20260806080000_runtime_agent_registrar.sql`: a registrar is
an ordinary auth user (RLS applies) listed in `runtime_agent_registrars` against
the runtimes it may write for. There is no insert policy on that table — grants
are provisioned with the service role, so a registrar cannot widen its own
scope.

## Hermes API contract

- `GET /health/detailed`
- `GET /api/sessions`
- `GET /api/sessions/:id/messages`
- `POST /api/sessions`
- `POST /api/sessions/:id/chat/stream`
- Bearer authentication with the per-runtime API key
- `X-Hermes-Session-Key` for employee-scoped context
