# hermes-agent patches

Two ordered patches with strict file allowlists:

- `hermes-agent-api-server-session-chat-v1.patch` → `gateway/platforms/api_server.py`.
- `hermes-agent-browser-multimodal.patch` → `tools/mcp_tool.py` and the new `tools/browser_multimodal.py`.

The installer stores both artifacts root-owned, mode `0444`. The updater verifies
an ordered bundle digest (names, lengths and full contents), applies both exactly,
and rejects modified or new files outside each patch's allowlist. `upstream_drift.py`
checks both by default; repeated `--patch` options support an explicit set.

The browser patch sends successful screenshot MCP `ImageContent` through Hermes'
`_multimodal` tool result so the active model receives image parts. Known native
capability is required. Other models use the configured `auxiliary.vision` route
with a real private temporary file and fresh random color challenge in the same
request. Missing/corrupt images, failed pixel challenges, invalid observations
and timeouts return `vision_unavailable`; HTTP success is not observation success.
Native delivery remains `observation_validity=unverified`, and upstream image drops
produce an explicit unavailable summary. Actual screenshot scope and a requested
full-page capture's byte-budget fallback propagate into native metadata and the
auxiliary model's prompt/result; a viewport is never described as the whole page.
The canonical helper source is
`runtime-worker/browser_multimodal.py`; keep it byte-identical to the new upstream file.

A request hook also refreshes `X-Hermes-Browser-Context` from the connection's fixed
profile `.env` on every request, supporting token rotation without reconnecting.
It only applies to the configured `hawala-hub` browser header, rejects unsafe file
permissions/symlinks, and refuses cross-origin redirects. The signing key never
enters the runtime. Modern Streamable HTTP is required for this scoped header.

The API patch now emits canonical `tool_call_id` from upstream's dedicated
start/completion callbacks and reports semantic visual failures. It unwraps the
actual MCP JSON transport envelope so a returned pending/running action retains
its queue/execution phase and a failed action remains failed. It observes the
real executor `_model_request_active` flag every 100 ms for `model.started` and
`model.completed`; short requests may fall between samples. It does not derive
model time from tool timestamps. `browser.model_wait_timeout_seconds` (default
120) and `browser.turn_timeout_seconds` (default 600) request existing Stop when
exceeded, then wait for executor acknowledgement; zero disables a budget.
`browser.vision_timeout_seconds` defaults to 45 (bounded to 1–120).

Verification: `test_browser_multimodal_contract.py` checks pixels, semantic validity,
cleanup, isolation and credential rotation; `test_browser_upstream_adapter.py`
uses the real SDK, registry HTTP server, MCP adapter and model-message conversion;
`test_browser_runtime_progress.py` checks real flags, Stop acknowledgement and SSE
correlation. The latter two require the pinned patched upstream on `PYTHONPATH`.
`check-upstream-contract.py` checks installed browser transport and model-message
contracts before an image can become a canary. Real provider probes are separate;
unit success is never evidence of a provider's ability to see pixels.

It adds the `session-chat-v1` run-control contract the Hub depends on —
SAME-ID admission retry, a stable single-writer scope, executor-acknowledged
Stop, and exact persisted-message replay — and, since 2026-09-04, the
multi-agent seam: REST mirrors of the tui_gateway JSON-RPC the Hub cannot
otherwise reach (`POST /v1/groups/{method}` for hosted rooms,
`GET /v1/delegation/status`, `POST /v1/runs/{id}/subagents/{sid}/steer`) and
`subagent.start` / `subagent.complete` forwarded on the session-chat stream.
The checker pins each of these on v2026.8.31. Without it, Stop is a front-end
gesture: the wrapper unwinds while the executor keeps running and its tool side
effects keep landing. `docs/CHAT_COMMAND_PROTOCOL.md` is the contract; this
patch is what makes the runtime honor it.

`deploy/hermes-upstream-update` applies the ordered patch set to every candidate image and refuses
to build if it does not apply **exactly** — no fuzz, no best-effort — and then
refuses again if an applied result touches a file outside its patch allowlist.

## Rebasing onto a new upstream

Upstream (`github.com/NousResearch/hermes-agent`) moves fast, so this patch
periodically stops applying and the weekly update fail-closes. That is the
system working: it will not roll an image it cannot build to contract.

Before touching anything, read the size of the job: the `upstream drift`
workflow keeps an issue (label `upstream-drift`) with the three-way conflict
table and the private-symbol scan for upstream `main` and the newest release
tag, or produce the same report locally:

```bash
python3 hermes-hub/runtime-worker/upstream_drift.py \
  --upstream /tmp/rb --base-sha <the sha this patch was last rebased on>
```

The 2026-09-03 report against v2026.8.31 (the v0.21.0 tag) is summarized in
`docs/plans/2026-09-03-upstream-v0.21-rebase-brief.md`: 16 conflict blocks,
concentrated in `_run_agent`'s inner `_run`/`_run_sync` (upstream restructured
that ~400-line block) and `_handle_stop_run`; upstream now mints a `run_id`
and tracks run status for session-chat turns itself, so the rebased patch
should shrink rather than grow.

To rebase, work in a throwaway worktree and let git do the matching:

```bash
git worktree add --detach /tmp/rb origin/main
cd /tmp/rb && git apply -3 <path-to-patch>   # 3-way: resolves offsets, marks real conflicts
# resolve conflicts, then:
git diff HEAD -- gateway/platforms/api_server.py > new.patch
```

Verify before trusting it:

```bash
git worktree add --detach /tmp/vc origin/main
cd /tmp/vc && git apply --check new.patch    # must be clean, zero offsets
git apply new.patch && python3 -m py_compile gateway/platforms/api_server.py
git diff --name-only HEAD                    # must print exactly the one file
```

The contract checker (`check-upstream-contract.py`) only runs **inside a built
image** — it imports `gateway` and shells out to the `hermes` CLI, so running it
against a bare source tree reports dozens of false failures. Build first, then
check.

### The judgment the tooling cannot make

A conflict means upstream changed code this patch also changes. Deciding
"take ours" wholesale is how a guarantee gets silently dropped — in both
directions. Read what upstream's change was *for* before resolving.

Worked example, 2026-08-12 rebase (upstream 964 commits ahead; 10 of them
touched this file, 213 lines net; 3 conflicts):

| Conflict | Resolution | Why |
|---|---|---|
| `_run_agent` call in `_run_and_signal` | ours | The turn must run as a task we can await under a cancellation latch. Upstream's plain `await` cannot express "the wrapper was cancelled, the executor is still alive". |
| SSE disconnect handler | ours | Deliberately **no** `task.cancel()`. Cancelling the aiohttp wrapper must not claim a terminal state while the executor thread runs; the latch publishes `cancelled` only once the executor returns. |
| agent creation site | **both** | Upstream added `_shutdown_interruptible_agents[id(agent)]` so a gateway shutdown can cooperatively interrupt in-flight API turns (their #63529). That is new, independent of our pre-start `stop_event` check, and taking only ours would silently reintroduce the bug they had just fixed. Register first, then check stop — the early return still runs the `finally` that pops the registry. |

That rebase also had to re-add `agent_ref: list = [None]`, which upstream
deleted from this scope after moving to its registry. (Superseded on
2026-09-03: the disconnect path now reads `self._active_run_agents[run_id]`,
which upstream populates via `active_run_id`, so `agent_ref` is gone again.)

Worked example, 2026-09-03 rebase onto v2026.8.31 / v0.21.0 (upstream ~5,800
commits past the previous tag; `api_server.py` +1,770/−1,021; 16 three-way
conflict blocks, 28 → 21 hunks). Verified without Docker by installing
upstream into a Python 3.11 venv: `check-upstream-contract.py` 140/140, and
upstream's own `tests/gateway` suite green with the patch applied.

| Conflict | Resolution | Why |
|---|---|---|
| run-id minting + `_set_run_status` on the session-chat stream | **theirs, extended** | Upstream now does this itself. Keep their call, add `created_at`, `surface="session_chat"`, `tool_activity=False`, and the `stop_event` registration next to it. |
| `_handle_stop_run`, `_handle_get_run`, `_set_run_status`, `_sweep_orphaned_runs_once` delegated to `api_server_runs.py` | **re-implement in the `api_server.py` wrapper** | Keeps the one-file seam. The wrappers call upstream's helpers (`_check_run_auth`, `_request_owns_run`, `_durable_run_status`, `_api_runs._set_run_status`) so room grants, run ownership and the idempotency store keep working, and add the latch/lock/`finalizing` semantics around them. |
| `_active_run_tasks[run_id] = task` after creating the stream task | **theirs (do not register)** | Upstream counts session turns via `_inflight_agent_runs`; a task entry double-counts in the shutdown drain (their test pins it). A Stop before the agent exists is recognised through `_run_stop_events` instead. |
| SSE disconnect handler | **both** | Latch first (ours), then `await self._drain_session_stream_task_on_disconnect(...)` (theirs) so the handler stays alive until the executor acknowledges — upstream's test pins that the control refs survive the disconnect. Still no `task.cancel()` in the handler. |
| `_run_agent` signature: `active_run_id` (theirs) vs `run_id`/`stop_event` (ours) | **both** | Accept all three; register the agent under `active_run_id or run_id`; pop both in `finally`. The two pre-`run_conversation` latch checks sit after upstream's `_shutdown_interruptible_agents` registration, as in 2026-08-12. |
| `_persisted_terminal_message_id` placement | — | It must go **above** `@_admit_api_agent_request`, not between the decorator and `_handle_session_chat`; the first port got that wrong and the decorator wrapped the resolver (`missing argument 'request'`, and the drain test returned 404 instead of 503). |

The checker moved with it: the `/v1/runs` interruption assertion follows
upstream's delegation into `api_server_runs.py` (upstream adopted the
executor-result rule), the `/v1/runs` Stop-race probe was dropped (the Hub
never calls `POST /v1/runs`; that path is upstream-owned now), and the
tool-callback slice is bounded by `async def _run_and_signal` instead of the
removed `agent_ref` line.

macOS note: upstream's `contributors/emails/` directory contains names that
differ only by case, so on a case-insensitive filesystem `git status` always
shows one of them modified. It is not part of the patch; Linux hosts (the
droplet, CI) do not see it.

## Related failure mode: API_SERVER_KEY drift

Not a patch problem, but it surfaces the same way — during a roll — so it is
worth knowing here.

The gateway resolves `API_SERVER_KEY` from the profile secret store
(`/opt/data/.env`) and falls back to the environment **only when the store has
no entry**. A stored value therefore *shadows* the env one, and the env value is
what compose injects, what `runtime-targets.json` hands the Hub, and what the
container healthcheck sends. Diverge them and `/health` still answers 200 while
every authenticated call gets 401: the runtime looks alive and is unusable.

The healthy shape (and what the per-employee runtimes have) is **no
`API_SERVER_KEY` line in `/opt/data/.env` at all**.

Diagnosed live 2026-08-12 on the company runtime. The drift had been dormant —
the already-running process held the old key — until a canary roll recreated the
container and it loaded the drifted store. `hermes-runtime-reconciler` now
distinguishes a 401 from an unreachable engine and names the shadowing file, so
the next occurrence reads `auth_key_drift(/opt/data/.env shadows API_SERVER_KEY)`
instead of a bare `unreachable`.

To check any runtime:

```bash
docker exec <container> sh -c \
  'stored=$(sed -n "s/^API_SERVER_KEY=//p" /opt/data/.env | head -1);
   [ -z "$stored" ] && echo aligned ||
   { [ "$stored" = "$API_SERVER_KEY" ] && echo aligned || echo DRIFTED; }'
```
