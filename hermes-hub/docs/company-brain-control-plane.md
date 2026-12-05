# Company Brain control plane

`/company-settings` is visible only to a user with the
`company_brain_operator` capability. The bootstrap migration grants that
capability only to `admin@example.com`; every page and API route checks the
capability again and all tables enforce the same boundary with RLS.

## Production activation

1. Link this checkout to the intended Supabase project and apply migrations:

   ```bash
   supabase link --project-ref PROJECT_REF
   supabase db push
   ```

2. Set `NEXT_PUBLIC_SITE_URL` to the public HTTPS Hub origin. Notion and
   GitHub OAuth callbacks are derived from that value.

3. Reinstall and restart the outbound Worker:

   ```bash
   sudo runtime-worker/install-runtime-worker.sh
   sudo systemctl restart hermes-runtime-worker
   ```

   The installer copies the allowlisted Company integration helper into the
   existing Marlon Company volume. `HERMES_COMPANY_CONFIG_PATH` must target
   that runtime's explicit `config.yaml`.

4. Recreate the Company container if its secret environment changed.

## Connections

- GitHub uses `https://api.githubcopilot.com/mcp/readonly`. A fine-grained PAT
  is the default because a third-party MCP host needs its own GitHub OAuth App.
  The token crosses the RLS-protected job queue once, is piped to the helper
  over stdin, stored in the Company runtime's private `.env`, and deleted from
  the job by the transition trigger. Optional OAuth App login reads
  `HERMES_GITHUB_MCP_CLIENT_ID` and `HERMES_GITHUB_MCP_CLIENT_SECRET` from
  `/home/hermes/runtimes/secrets/marlon-company.env`.
- Notion uses Hermes' native OAuth implementation with the official
  `https://mcp.notion.com/mcp` endpoint. Discovery, dynamic client
  registration, PKCE, state validation, exchange, refresh state, and rollback
  remain inside Hermes. Runtime registration is restricted to Notion's
  `notion-search` and `notion-fetch` tools (plus their documented unprefixed
  aliases), so the dashboard's read-only label is enforced.
- Intercom retains the existing `intercom-readonly` MCP server and
  `INTERCOM_ACCESS_TOKEN` runtime secret. The UI can health-check or disable
  the binding but cannot replace or reveal that secret.

Every provider supports status checks and runtime enable/disable. GitHub and
Notion also support disconnect, which removes stored MCP OAuth state or the
bearer token reference and disables the server.

## Configuration revisions

Configuration proposals are immutable, non-secret JSON revisions. The Worker
claims the assigned Company runtime job, validates the schema and Hawala
safety ceilings, preserves existing MCP/platform bindings, atomically writes
`config.yaml`, and rolls back if the assigned runtime health check fails.

## Company Base freshness

`${HERMES_RUNTIME_ROOT}/company-base/hawala-current` is bind-mounted `:ro` into
every employee container as `/opt/company-base`. The worker module
`runtime-worker/refresh_company_base.py` re-snapshots it after every brain
release lands, plus a daily safety net guarded by `MANIFEST.sha256`'s mtime:

- `knowledge/` is copied verbatim from the company runtime's
  `/opt/data/knowledge` (via `docker exec tar`; the volume is 0700/uid-mapped
  and unreadable host-side), so **release activation is what updates the
  shared base**.
- `skills/` is rebuilt from the curation allowlist
  (`company-base-allowlist.txt`, template in `infra/runtime/`; deploy it to
  `${HERMES_RUNTIME_ROOT}/company-base/` or point
  `HERMES_COMPANY_BASE_ALLOWLIST` at it). The isolation list in
  docs/COMPANY_BRAIN_CAPABILITY_MIGRATION.md (gaming, smart home, Apple
  personal automation, red-teaming, macOS control, model training) must never
  be allowlisted.
- `refresh-company-manifest.py` then re-stamps `MANIFEST.sha256` atomically,
  and the outcome lands in `company_runtime_health` (definer RPC
  `record_company_base_refresh`), which feeds the freshness card on
  `/company-settings` — fresh <48h, aging <7d, stale beyond that or with no
  recorded manifest.

Because the mount is read-only from the host path, updated files appear inside
running containers without a restart. **Caveat (unverified live):**
hermes-agent may cache parsed skills in-process; if a refreshed skill does not
take effect, use the documented skills reload (or restart the container) —
record what you observe here when this is first exercised on the pilot.
