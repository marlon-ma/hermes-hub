# Hermes Hub

Dashboard-first workspace for Hawala employees and their Hermes agent teams.

## Local development

```bash
pnpm install
pnpm dev
```

Without Supabase environment variables, the app runs in UI Preview mode. To enable authentication, create a dedicated Supabase project and copy `.env.example` to `.env.local`.

## Remote Hermes

The Home composer now reaches Hermes through either a co-located authenticated
SSE bridge or the outbound-only Supabase job bridge used by Netlify. Supabase
identity and active Hawala membership are checked before the employee-scoped
runtime session is created. See
[`docs/runtime-bridge.md`](docs/runtime-bridge.md) for the DigitalOcean cutover,
private networking, and environment configuration.

## Chat execution boundary

Browser chat combines a principal-scoped IndexedDB recovery envelope, a
metadata-only Postgres command ledger, and the patched runtime's
`session-chat-v1` run-control contract. Together they enforce exact SAME-ID
admission retry, stable logical single-writer scope, immutable runtime/profile
execution snapshots, exact persisted-message replay, and executor-acknowledged
Stop. Goal Mode remains temporary per-turn instructions and does not modify the
user message, selected profile, SOUL, memory, or tool grants.

A Hub-process restart can reconcile a stored run ID while the same runtime
process remains alive, but cannot reattach the original browser stream. A
runtime-process restart loses its in-memory run record and falls back to the
`uncertain` review barrier. Tool/subagent work has no independent durable child
ledger. See
[`docs/CHAT_COMMAND_PROTOCOL.md`](docs/CHAT_COMMAND_PROTOCOL.md) for the exact
state machine, Stop semantics, and staging release gate.

## Company Brain control plane

`/company-settings` is an organization-level configuration surface protected
by the `company_brain_operator` capability and Supabase RLS. The initial
bootstrap grant is limited to `admin@example.com`. Non-secret Hermes settings
are saved as immutable revisions and applied to the shared Company Runtime by
the outbound worker; provider credentials remain on the runtime host. See
[`docs/company-brain-control-plane.md`](docs/company-brain-control-plane.md)
for production activation and connection behavior.

## Product boundary

- Dashboard is the primary workspace; Slack is a channel adapter.
- One primary Hermes belongs to each employee.
- New Agent profiles receive a real context baseline (`skills`, web, files,
  terminal) plus role-specific capabilities; consequential actions remain
  governed by identity, credentials, and confirmation.
- Agent Reach routes public research through Exa first and keeps configured
  native web search/extraction available as a one-shot fallback.
- Models, tools, data sources, and history imports remain separate concepts.
- OAuth credentials never enter agent context.
