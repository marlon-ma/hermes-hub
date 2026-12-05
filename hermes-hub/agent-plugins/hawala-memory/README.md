# Hawala Context Memory Engine

A local-only, scope-first Hermes context engine. It adds approved memory recall
before a provider request while retaining the built-in `ContextCompressor`.

## Safety invariants

1. **No network client.** SQLite only.
2. **No automatic chat ingestion.** Raw Slack/session history is not indexed by
   this engine. Writing requires an explicit CLI command or a future reviewed
   Publish-to-Company adapter.
3. **Fail closed.** A missing immutable `sessions.user_id` means no retrieval.
4. **Hard filters before ranking.** Only `approved`, in-date memories from the
   company scope, current actor scope, matching project scope, or matching
   thread scope are eligible.
5. **No `cwd` access control.** Project scope must be supplied by a reviewed
   mapper; a shared workspace path is never used as an identity boundary.
6. **No destructive forgetting.** Records transition to `superseded` or
   `expired`; these statuses are excluded from prompt injection.

## Ranking

Eligible records are reranked by relevance, authority, importance, and a soft
recency signal. Recency cannot make candidate, expired, superseded, or
cross-scope records eligible.

The default implementation uses SQLite FTS5 plus deterministic local token
hashing. It has no model download or external embedding endpoint. A local
embedding backend can be added later behind the same hard scope filters.

## Local operations

Create an approved company memory only when it has a reviewed source anchor:

```bash
cd /opt/data/workspace/hawala-context-memory
python3 -m context_memory.cli add \
  --content 'Refund policy requires source verification.' \
  --scope company --source approved_knowledge \
  --source-anchor 'company-knowledge:refund-v2' \
  --authority 3 --importance 3 --approve
```

Search as a specific authenticated actor:

```bash
python3 -m context_memory.cli search 'refund policy' --actor-id '<immutable-actor-id>'
```

A non-approved record can be staged by omitting `--approve`; staged candidates
are never returned to the model.

## Hermes integration

The deployable plugin lives at:

```text
/opt/hermes/plugins/context_engine/hawala-memory/
```

It is intentionally **not enabled by installation**. To activate after a
shadow-evaluation and an external supervised gateway restart:

```bash
hermes config set context.engine hawala-memory
hermes config check
hermes gateway restart
```

The plugin reads only:

- `/opt/data/context-memory/memory.db` (local approved-memory index)
- `/opt/data/state.db` (read-only actor/thread scope resolution)

It does not write either DB during request selection except retrieval counters
inside its own local memory DB.

## Test

```bash
python3 -m unittest discover -s tests -v
```

## Provenance & deployment (added 2026-08-08)

This code was rescued from its original home — the `hermes-marlon-company`
container (`/opt/data/workspace/hawala-context-memory`, dev source with tests;
`/opt/data/plugins/hawala-memory`, installed artifact) — where it lived
un-versioned. This directory is now the source of truth; the two container
copies are deploy targets.

**Install into a runtime container** (until provisioning ships it automatically):

1. Copy `context_memory/`, `hermes_plugin/__init__.py` (as the plugin dir's
   `__init__.py`) and `plugin.yaml` to `<container>:/opt/data/plugins/hawala-memory/`.
2. In the runtime's `/opt/data/config.yaml`:
   `plugins.enabled: [hawala-memory]` and `context.engine: hawala-memory`.
3. Memory database default: `/opt/data/context-memory/memory.db`
   (override with `HAWALA_CONTEXT_MEMORY_DB`). The Know Yourself importer
   (`runtime-worker/personal_import/`) writes the same schema.
4. Restart the runtime to load the plugin (supervised — this also activates
   the session finalize hook).

Steps 2 and 4 are automated by `install-into-runtime.py <actor-id>` — copy it
into the container and run it with the image's venv python; it edits
`config.yaml` idempotently and keeps a `.pre-hawala-memory` backup.

## Single-tenant runtimes (personal containers)

A personal runtime serves exactly one human, but its sessions may carry no
`sessions.user_id` — identity is the container itself, established at
provisioning. Bind the actor explicitly with either:

- `HAWALA_CONTEXT_ACTOR_ID=<actor>` in the container environment, or
- `context.actor_id: <actor>` in `/opt/data/config.yaml` (preferred — no
  secrets-file edit and no container recreate).

Without one of these, scope resolution stays fail-closed exactly as before, so
multi-tenant runtimes are unaffected. A session that *does* carry a `user_id`
always wins over the configured default.

Verified live on 2026-08-08: 192 imported memories in a personal runtime,
recalled through a real dashboard session (`retrieval_count` 88 → 328 across
two probes).

Tests: `PYTHONPATH=. python3 -m unittest discover -s tests -t .` (18 cases).
