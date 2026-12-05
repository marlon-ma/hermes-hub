# personal_import — Know Yourself archive importer

Imports official AI-chat exports into the user's runtime container as two SQLite
layers, then distills long-term memories through the same contract the live
hawala-memory pipeline uses.

```
official export zip (ChatGPT / Claude / Gemini Takeout / Claude Code JSONL)
  → normalize (per-source parser, deterministic)
  → credential hard-filter (secretfilter.py — keys/PEM/seed material never stored)
  → archive.db   conversations + messages + FTS5   ← searchable immediately
  → chunker (~24K-token chunks, candidate budget is PER CONVERSATION, ≤5)
  → Extractor (LLM, advisory)  → token-overlap dedupe → Curator (LLM, advisory)
  → gate.py (deterministic: thresholds c≥0.80 d≥0.75, sensitivity policy, forced actor scope)
  → memory.db    deployed hawala-memory schema (memories / curation_events / session_summaries)
```

Stdlib only — the package is `docker cp`-ed into the container and run with the
image's python3. No DDL is executed against an existing `memories` table.

## CLI

Run from `runtime-worker/` (or any cwd with the package on `PYTHONPATH`):

```bash
python3 -m personal_import archive <zip-or-dir>... --data-dir /opt/data/knowyourself \
    [--source auto|claude|chatgpt|gemini|claude_code] [--job-dir <dir>]

python3 -m personal_import distill --data-dir /opt/data/knowyourself \
    --actor-id <user> --policy strict|personal --engine anthropic|mock \
    [--job-id <id>] [--job-dir <dir>] [--max-chunks N] [--model <model>]

python3 -m personal_import stats  --data-dir /opt/data/knowyourself
python3 -m personal_import search --data-dir /opt/data/knowyourself "query" [--limit N]
```

Progress: JSON lines on stdout; the latest line is mirrored to
`<job-dir>/progress.json` for the runtime worker to relay into
`personal_import_jobs.progress`.

## Idempotency / incremental re-import

- conversation id = `uuid5(source + source_conv_id)`; message id includes a
  content hash. Re-importing an overlapping export: unchanged conversations are
  no-ops, grown ones are replaced and re-queued for distillation
  (`content_hash != distilled_hash`).
- memory id = `uuid5(source_anchor + content)` — re-distilling never duplicates.
- distill checkpoints per (job_id, chunk_index) in `import_checkpoints`; a
  killed run resumes where it stopped.

## Engine credentials

`--engine anthropic` reads `ANTHROPIC_API_KEY`, optional `ANTHROPIC_BASE_URL`
(model-gateway routing) and `HERMES_IMPORT_MODEL` (default Haiku 4.5) from the
environment — never from argv. `--engine mock` is deterministic for tests.

## Sensitivity policy (user decision, 2026-08-07)

- `strict` (default): identity-category content (passport, SSN, KYC…) is
  rejected at the gate.
- `personal`: stored but flagged `sensitivity=high`; recall-time controls
  decide where it may surface.
- Credentials are stripped before storage under **both** policies.

## Verified against real exports (2026-08-07)

- Google Takeout Gemini (99MB zip): 295 conversations / 2,127 messages parsed,
  timestamps + per-conversation grouping via app URLs.
- Claude.ai export: 112 conversations / 1,422 messages.
- Idempotent re-run: 100% `unchanged`. FTS search verified across both sources.
