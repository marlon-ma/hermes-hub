# Chat command protocol

Protocol v2 is implemented in this branch but is not production-deployed by
this change. It does not modify Hermes profiles, SOUL, memories, or tool grants.

The protocol has three cooperating authorities:

1. the browser keeps an exact, principal-scoped recovery envelope;
2. Postgres admits one logical writer and stores immutable execution evidence;
3. the patched runtime supplies per-run control, terminal effect evidence, and
   the exact persisted assistant-message pointer.

No one layer is allowed to infer success, Stop, or safe retry on its own.

## Guarantees and limits

| Guarantee | Enforcement |
|---|---|
| SAME-ID retry uses the byte-equivalent request | The complete POST body, Goal/model choice, and image data URLs are committed to IndexedDB before network I/O. |
| A browser account cannot recover another account's prompt or image | IndexedDB, active-command keys, drafts, and model choices are scoped by a server-derived organization+user principal; every command/control request is checked against the current identity. |
| One logical writer per conversation target | A Postgres partial unique index and advisory lock cover `(user, logical target scope, session)` across runtime/profile replacement. |
| Old command evidence survives reprovisioning | The ledger keeps immutable `runtime_id` and `runtime_profile` snapshots without a cascading runtime FK. |
| Success is exactly replayable | `succeeded`/`blocked` require the runtime-native persisted SessionDB message ID; replay never chooses the latest assistant message. |
| Stop is not a local-abort claim | `cancelled` requires the runtime executor to exit and both runtime status and observed SSE to report no tool activity. |
| Ambiguous execution never authorizes a fresh UUID | Transport failures, early HTTP errors, missing status, runtime failure, and unproved cancellation retain the same command identity or become `uncertain`. |

Still out of scope:

- reattaching the original browser SSE after a Hub restart;
- durable run status across a runtime-process restart;
- independent validation that a Goal result is correct;
- durable child rows for individual tools or delegated subagents.

## Browser admission and recovery

The browser generates a UUID command ID and a UI message pair, then writes a
versioned `PendingChatCommand` to IndexedDB before POST. The record contains the
exact immutable POST body plus the user/assistant UI IDs and full attachment
metadata. If IndexedDB is unavailable or full, the command is not sent.

The recovery principal is an opaque SHA-256 namespace derived server-side from
organization and user IDs. It is present in:

- the IndexedDB record and scope index;
- active-command, draft/order, model, seen, Goal and spoken-reply localStorage keys;
- POST bodies and GET/DELETE/PATCH query strings.

The server recomputes it from the authenticated identity. A stale tab after an
account or organization switch receives `identity_changed` and reloads; an auth
listener and visible-tab health recheck provide an earlier client-side gate.
On the version-1→2 IndexedDB upgrade, unscoped prompt/image envelopes are
destroyed rather than attributed to a guessed owner. Legacy unscoped
localStorage chat records are likewise removed on composer mount.

Every ambiguous POST result is reconciled through command-specific GET. Even a
current `400`, `401`, `403`, or `429` cannot prove that an earlier SAME-ID POST
was never admitted. Ten seconds of GET `404` therefore becomes
`admission_unknown`, not permission to create a new UUID. “Retry admission”
loads and re-POSTs the exact IndexedDB envelope under the same command ID.

The browser accepts success only after the streamed terminal frame is followed
by authoritative command GET returning `succeeded` with the exact durable
answer. A clean SSE EOF, partial delta, or optimistic runtime terminal frame is
not sufficient. The pending envelope is deleted only after an authoritative
terminal/review result or a confirmed Stop.

## Identity, logical scope, and execution snapshot

The canonical payload digest covers message and attachment bytes, logical
session, requested model/provider (including `auto`), title, Chat/Goal mode,
protocol version, and opaque logical target scope.

- Workspace targets use `workspace:<mode>`.
- Direct Agent targets use `agent:<definition-id>` and are admitted only when
  the installation has a real direct profile. A legacy via-Saad agent cannot
  masquerade as a separate target while executing in the default profile.
- `runtime_id` and `runtime_profile` are immutable execution snapshots. They do
  not enter the logical writer key, so reprovision/profile rotation cannot
  bypass an existing uncertain barrier.

SAME-ID reuse returns the original execution snapshot. Result lookup and run
control occur only when the currently routable runtime/profile exactly match
that snapshot; otherwise the result is unavailable and the safety window is
retained. This prevents numeric SessionDB IDs or run IDs on a replacement
runtime/profile from being mistaken for the old command.

Company runtimes are organization-owned and may have
`runtime_instances.user_id = NULL`; Personal runtimes must match the access-row
owner. The claim RPC also
revalidates active membership and the full organization/workspace/access tuple.
All mutation RPCs are service-role-only wrappers over private security-definer
functions; direct table DML is revoked from the service role as well as browser
roles.

## State machine

```mermaid
stateDiagram-v2
    [*] --> accepted: atomic claim
    accepted --> running: runtime stream/run registered
    accepted --> failed: proven pre-execution startup rejection
    accepted --> stopping: Stop reserved before stream registration
    accepted --> succeeded: restart reconciliation finds exact terminal
    accepted --> blocked: restart reconciliation finds blocked Goal
    accepted --> cancelled: runtime proves no-tool cancellation
    accepted --> uncertain: admission/execution outcome cannot be proved
    running --> running: heartbeat / finalizing
    running --> stopping: user Stop reserved
    running --> succeeded: terminal + exact persisted pointer
    running --> blocked: blocked Goal + exact persisted pointer
    running --> cancelled: executor exited, no tool activity
    running --> uncertain: failure, lease expiry, missing pointer, or possible effects
    stopping --> stopping: executor unwinding / finalizing
    stopping --> succeeded: natural completion won Stop race
    stopping --> blocked: natural blocked result won Stop race
    stopping --> cancelled: executor exited, no tool activity
    stopping --> uncertain: Stop/effects cannot be proved
    uncertain --> resolved: user confirms external-effects review
```

`succeeded`, `blocked`, `failed`, `cancelled`, and `resolved` are terminal.
`uncertain` can move only to `resolved` by the authenticated user with reason
`external_effects_checked`. A succeeded/blocked row whose runtime transcript is
gone keeps its terminal state and may receive `reviewed_at` after the user
checks the external result; it is never rewritten as “not admitted.”

The schema enforces that only `succeeded`/`blocked` contain a non-null
`assistant_message_id`, and that both states must contain one. Runtime run IDs,
assistant pointers, and execution snapshots are immutable once present.

## Lease and restart reconciliation

- Hub renews accepted/running/stopping leases every 60 seconds to 35 minutes.
- Lease expiry is reconciled atomically inside Postgres, rechecking the locked
  row so a concurrent heartbeat cannot be overwritten by a stale read.
- An expired active command becomes `uncertain`; another writer is never
  admitted automatically.
- The runtime exposes `queued`, `running`, `waiting_for_approval`, `stopping`,
  `finalizing`, and terminal states. `finalizing` means the executor exited but
  the exact durable pointer is still being established, so polling continues.
- After a Hub-process restart, GET/Stop can reconcile the stored
  `runtime_run_id` against the still-live runtime process. Runtime-process
  restart loses this in-memory registry and falls back to the uncertain/lease
  barrier.

For an old/mixed-fleet runtime with no run-control ID, or when the immutable
runtime/profile snapshot is no longer routable, user acknowledgment is delayed
until `completed_at + 35 minutes`. A runtime 404 on a replacement target is not
accepted as proof that the original executor stopped.

## Runtime `session-chat-v1` contract

The versioned runtime patch provides:

- `X-Hermes-Run-Control: session-chat-v1` and `X-Hermes-Run-Id` headers;
- registration of session chat in `/v1/runs/{run_id}` and `/stop`;
- a cross-thread cancellation latch checked before and after agent creation,
  closing the pre-agent Stop/disconnect race;
- `cancelled` only after the executor has actually returned;
- mandatory monotonic `tool_activity` on every status record;
- terminal `output` and an exact `persisted_message_id` established from the
  SessionDB row written by this run;
- root-to-compression-tip resolution before history read and message write.

Missing/malformed `tool_activity` is a protocol error, never `false`. A Stop
poll accumulates runtime-side tool evidence and ORs it with SSE-observed tool
events. Any tool activity keeps the command `uncertain`, because stopping the
executor cannot undo a completed external write.

The patch is shipped and rolled as described in
[`RUNTIME_IMAGE_ROLLOUT.md`](../infra/runtime/RUNTIME_IMAGE_ROLLOUT.md). Hub is
activated only after the fleet converges on the required patch digest.

## Goal Mode

Goal Mode sends its bounded contract through the runtime's ephemeral
`instructions` field. It does not alter the persisted user message, profile,
SOUL, memory, or tool grants. The final output must end with exactly one line:

```text
HERMES_GOAL_STATUS: complete
```

or

```text
HERMES_GOAL_STATUS: blocked
```

The marker is removed from the visible transcript. Missing/invalid markers,
runtime errors, and cancellations after execution starts become `uncertain`,
not retryable `failed`, because tools may already have changed an external
system. The marker remains a model assertion, not an independent quality
validator.

## Steer

`POST /api/hermes/chat/{commandId}` with `{ "text": "…" }` hands the running
agent a note without stopping it. The Hub forwards it to the runtime's
`POST /v1/runs/{run_id}/steer` (upstream `features.run_steer`, v0.21+), which
queues the text and appends it to the **next tool result at an iteration
boundary** — an in-flight tool is never cut, and the note is not a user
message in the transcript.

Steer has no barrier semantics and no ledger transition: nothing external
happens because of it. The gates are only that the command is `running` with a
durable `runtime_run_id` and that the execution snapshot still matches. A
runtime 409 (`run_not_accepting_steer`: the run finished, is stopping, or has
not started its agent yet) is surfaced as a Hub 409 and the note stays in the
composer to resend as an ordinary turn. Because it rides the durable run id,
Steer works whether or not this Hub process still holds the live stream.

## Failure matrix

| Event | Authoritative outcome |
|---|---|
| SAME-ID, exact payload/scope | Reuse original row and execution snapshot; never rerun. |
| SAME-ID, changed payload/scope | Conflict; no execution. |
| New ID while writer active or uncertain | Reject with the blocking command ID. |
| Browser refresh/navigation | Recover exact envelope and poll the same command. |
| Clean SSE EOF with terminal frame | Still GET the ledger; success only with exact durable answer. |
| Transport/HTTP failure or command GET 404 | Preserve SAME-ID as `admission_unknown`/unavailable; never mint automatically. |
| Runtime failure after execution starts | `uncertain`; inspect effects before new work. |
| Stop still unwinding/finalizing | `stopping`; keep polling. |
| Runtime cancelled, no tool activity anywhere | `cancelled`. |
| Runtime cancelled after any tool activity | `uncertain`. |
| Runtime/profile replaced | Do not dereference old IDs on the new target; wait/review. |
| Exact result missing after terminal ledger commit | `result_unavailable`; Check again or explicitly review, never rerun automatically. |
| Runtime tool/subagent outlives top-level evidence | No independent child ledger; parent remains conservative. |

## Verification gates

Repository gates include TypeScript, ESLint, all Node tests, production Next.js
build, embedded PostgreSQL execution of the complete migration, Supabase-like
ACL simulation, runtime patch contract tests, the upstream gateway suite, and
Python worker/model/browser/memory/ops suites in CI.

Before production release, complete [`STAGING_RUNBOOK.md`](STAGING_RUNBOOK.md):
real Supabase RLS/role checks, independent-connection claim/heartbeat races,
effectful Stop and failure injection, compression-tip replay, Hub restart,
runtime-process restart fallback, mixed-fleet reconciliation, and canary/soak
evidence. Record command IDs, run IDs, message IDs, execution snapshots, states,
and audit rows.
