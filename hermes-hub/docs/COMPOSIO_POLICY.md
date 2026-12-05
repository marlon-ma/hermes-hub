# Composio Personal Tool Policy

How the personal integration platform decides which Composio tools a Personal
Runtime may call. Code: `lib/composio/policy.ts` (pure evaluation) and
`lib/composio/policy-catalog.ts` (the versioned seed). Plan context:
`docs/plans/2026-08-24-composio-personal-integration-platform.md` (Task 4)
and its binding review `docs/plans/2026-08-24-composio-plan-review.md`.

## Deny by default

The catalog is an allowlist. Any (toolkit, tool, version) triple not present
in `PERSONAL_TOOL_POLICY_CATALOG` is refused with `unknown_tool` — there is
no "log and allow" mode and no runtime override. Bumping a tool's reviewed
schema means adding a new entry with a new `version` pin; the old pin stops
matching and is therefore blocked.

Two refusals are unconditional:

- **No explicit connected account, no execution.** A missing or empty
  `connectedAccountId` is refused (`account_required`) before any other rule,
  for every decision class including reads. This is the structural guard
  against cross-user/cross-account confusion: there is no code path that
  falls back to "some" account.
- **Unknown arguments are refused**, never silently stripped
  (`argument_not_allowed`). Numeric caps (e.g. `per_page`) clamp values into
  bounds instead.

## Decision classes

| `decision` | Meaning | Result |
|---|---|---|
| `read` | Bounded, side-effect-free read | `allowed` with clamped args + output ceiling |
| `draft` | Creates a provider-side draft without sending it; subject to the write kill switch | `allowed` (risk `draft`) |
| `approval` | Provider write | `approval_required` with `approvalAction`, deterministic `digestPayload`, redacted `displaySummary` |
| `blocked` | Explicitly reviewed and rejected | `refused` (`blocked`) |

Absent = blocked. A `blocked` entry exists only to document a review outcome
for a tool people keep asking about; it behaves like absence.

## Adding a tool

Open a PR against `lib/composio/policy-catalog.ts`. Reviewers check:

1. **Classify the risk.** Is it truly a read? Anything that mutates provider
   state — including "harmless" ones like marking read or starring — is
   `approval` (or `blocked`). When unsure, block.
2. **Verify the slug and pin the version.** Confirm the tool slug against the
   live Composio catalog (`GET /tools?toolkit_slug=...`), and set the Hermes
   `version` pin (`v1`, `v2`, ...) for the argument surface you reviewed.
3. **Write the argument allowlist.** Enumerate every allowed argument by
   name; add numeric `caps` for pagination/size-style arguments. No wildcard
   exists on purpose.
4. **Set the output ceiling.** `maxOutputBytes` must reflect what the agent
   actually needs (reads default to 64 KiB in the pilot). The broker
   truncates above it.
5. **Name the approval action** (approval entries only): dotted
   `"<toolkit>.<object>_<qualifier>.<verb>"`, e.g.
   `github.issue_comment.create`. Stable forever once shipped — approval
   audit history keys on it.
6. **Redact user content.** Any argument carrying user-authored or
   provider-private text (bodies, messages, file content) goes in
   `redactSummaryFields` so audit logs and approval cards never show it
   verbatim.
7. **Add tests.** Every new entry needs at least a clamp/refusal case in
   `lib/composio/policy.test.ts`.

Gmail and Google Calendar entries are refused in review until the Task 16
security/privacy/provider gate signs off — see the note at the top of the
catalog file.

## The 20-tool cap

`validateCatalog` throws if more than `MAX_PRELOADED_TOOLS = 20` non-blocked
entries exist. Rationale:

- **Review capacity is the real bottleneck.** Every entry is a hand-reviewed
  security decision (risk class, allowlist, ceilings). A cap keeps the
  reviewed surface honest instead of letting the catalog drift into "1000+
  supported" territory the team has not actually reviewed.
- **Sessions preload tools.** The broker creates Composio sessions from the
  non-blocked set; 20 keeps the preloaded tool surface (and the agent's tool
  prompt space) small and auditable.
- **It forces prioritization.** Raising the cap is a deliberate, reviewed
  constant change with its own PR — not a side effect of one more toolkit
  landing.

`validateCatalog` also rejects duplicate (toolkit, tool, version) keys,
approval entries without an `approvalAction`, and non-positive output
ceilings, and it runs at catalog import time so a malformed seed fails the
build rather than evaluating requests.
