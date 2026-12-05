---
name: connected-app-tools
description: Read and act in the owner's connected apps — Gmail and other mailboxes, GitHub, Slack, Notion, LinkedIn, and any other toolkit they connected in Hermes Hub → Connections — through the native mcp__apps__* tools (or the app_tools.py CLI fallback). Use this whenever a request concerns an account or mailbox reachable through Connections, including one that is not the owner's primary Google Workspace address.
---

# Connected app tools

<!-- hermes-composio-skill v3 -->

These are the apps the owner connected in **Hermes Hub → Connections**. They
are a *separate* set of credentials from anything else you can reach, and the
only route to them is the Personal Tool Gateway, which holds no credential you
can read. Before answering that you cannot reach some mailbox or account, list
the accounts and look: the owner may well have connected it already.

## The tools

The gateway is registered as the MCP server `apps`, so these are native tools:

| Tool | What it does |
|---|---|
| `mcp__apps__search` | Find the tools you are allowed to use for a task (plain-words query, optional `toolkit`). Each hit carries `toolkit`, `tool`, `version`, and `decision`. |
| `mcp__apps__schema` | Input schema for one tool from a search hit. |
| `mcp__apps__accounts` | The owner's connected accounts with their `connected_account_id` and a masked identity hint. |
| `mcp__apps__execute` | Run one tool against one explicit account. |

If the MCP tools are unavailable in this session, the same four operations
exist as a CLI with identical semantics:

    python /opt/data/skills/productivity/apps/scripts/app_tools.py search|schema|accounts|execute ...

## Workflow — always in this order

1. **search** first. Anything not returned is unavailable — do not guess tool
   slugs.
2. **schema** next, only for a tool you found, so the arguments are right on
   the first try.
3. **accounts** before any execute. **Always pass an explicit
   `connected_account_id`** — there is no default account. If more than one
   account matches (say a work and a personal GitHub, or two mailboxes), ask
   the owner which one to use before acting; never pick silently.
4. **execute** last, with the exact `toolkit`, `tool`, `version`, the account
   id, and `arguments` per the schema.

Mail works the same way. To answer "what is in that mailbox", resolve the
account first, then read: `GMAIL_GET_PROFILE` returns the mailbox's own
address, which is how you tell two connected mailboxes apart before quoting
anything from either. Messages come from `GMAIL_FETCH_EMAILS`; keep
`max_results` small — one marketing email can pass the output ceiling on its
own and truncate the reply.

## Approvals

Write actions need the owner's one-tap approval. When `execute` returns
`status: "approval_required"` with a `proposal_id` (the CLI exits 3 and prints
a JSON object with `status` and `proposal_id`):

1. Tell the owner in plain language what the action will do (which app, which
   account, what it changes), and that the confirmation card is **right here in the chat** (expires in 30 minutes).
   Do not direct them to a separate approvals page or ask them to type a second confirmation.
   Do not claim the action succeeded just because it was approved; inspect the execution result.
2. Do **not** re-draft or change anything. After they approve, call `execute`
   again with the **identical** arguments plus `approval_proposal_id` (CLI:
   the identical command with `--proposal <id>`). Editing any part — even one
   argument — changes its signature and the approval is rejected.
3. `approval_pending` means it is still waiting — wait and retry with the same
   id. If it reports declined or expired, ask the owner whether to propose it
   again.

Reads (`search`, `schema`, `accounts`, and read-class tools) never need
approval — run them directly.

## Output discipline

Results are JSON and can be large even after server-side truncation. Never
paste a large raw result into the conversation — extract the few fields that
answer the question, summarize the rest, and offer to dig further. If a result
arrives truncated, narrow the request (filters, pagination) instead of
retrying the same call.
