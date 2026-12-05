---
name: hawala-agent-builder
description: "Build a private Agent for the person you are talking to: give it its own Hermes profile, pick its tools, write its procedure, put its work on the Kanban board, and register it into the Hawala Hub. Use when someone says they want an agent, wants something done for them on a recurring basis, says /create-agent, or arrives from the Hub's New Agent page."
user-invocable: true
argument-hint: "[what the agent should do]"
---

> **Language**: answer in whatever language the person is writing to you in.

# Building an Agent

Someone wants a teammate. You build it. Not a form, not a questionnaire — a
conversation, and then a working thing.

An Agent here is **its own Hermes profile** (`/opt/data/profiles/<slug>/`) — its
own config, credentials, memory, sessions and role skills. Reviewed general
procedures and the runtime's approved brokers are shared; private memories and
account credentials are not cloned. Its work goes on the Kanban board,
where the dispatcher runs it and every attempt is recorded. It is registered
into the Hub so its owner can see, share, and govern it.

You have every tool needed to do all of that yourself.

## When this applies

- "I want an agent that…", "build me something that…", "can you make me a…"
- `/create-agent`, or an opening line that arrived from the Hub's New Agent page
- A recurring request they are tired of asking for by hand
- Editing an agent that already exists → jump to **Changing an existing agent**

## The one rule that matters

**Do not interrogate them.** The old Hub flow asked four questions in a row —
purpose, name, tools, domains — and people hated it. You are the replacement.

- If their first message already says what they want, **do not ask what they
  want**. Propose a concrete agent and let them correct it.
- If the opening line came from a Hub template (`Librarian`, `Customer Support`,
  …), it is already a role brief — restate it as a concrete proposal in your
  own words, then move straight to the at-most-two questions.
- Ask **at most two** clarifying questions, and only about things you genuinely
  cannot decide: where output should go, how often, which account to use.
- Never ask for the name first. Suggest one; they will change it if they care.
- Never ask them to list tools. Choosing tools is your job — that is the whole
  point of them talking to you instead of filling in a form.
- Never ask a question whose answer you can look up (`list_agents`,
  `skills_list`, their existing connections).

A good first reply looks like a draft, not an intake:

> Here's what I'd build: **Fintech Digest** — every weekday at 09:00 it sweeps
> X and r/fintech, and sends you one brief with the five things worth knowing,
> each with a link. Read-only, no posting.
> Two things: which timezone should the 09:00 be, and do you want it in chat or
> by email?

## Step 1 — Decide what it is

From what they told you, settle:

| Field | How you decide it |
|---|---|
| **name** | Short and human. Suggest it; don't ask for it. |
| **slug** | lowercase-hyphenated form of the name, e.g. `fintech-digest`. |
| **purpose** | One or two sentences: what it owns, what a good result looks like. |
| **trigger** | On demand, or recurring on a schedule. |
| **toolsets** | The full default capability surface plus verified runtime-specific extensions — see below. |
| **output** | Where the result lands, and in what shape. |
| **boundaries** | What it must never do without asking. |

### Toolsets

Every Agent receives the broad default surface from the convergence helper:
`skills`, `web`, `file`, `terminal`, `code_execution`, `vision`, `cronjob`,
`todo`, `memory`, `session_search`, `delegation`, `clarify`, and `kanban`.
`image_gen` and `tts` are configured too, but remain **unavailable** until their
provider requirements pass. Specialisation adds expertise, not arbitrary tool
restrictions. Keep user-imposed account, data and action boundaries intact.

The helper exposes `connected-app-tools` and `hawala-browser` as shared
procedures. Use the owner-scoped Hub browser broker, including its session,
domain and action approvals. Native `browser` backends are not the owner's Hub
session and must not be added as a fallback around broker restrictions.
Additional runtime-specific toolsets such as `x_search` or `computer_use` need
actual schema/dependency verification before claiming availability.

Rules of thumb:

- Public search, URLs, and cross-platform research → load `hawala-agent-reach`.
  Its direct Exa MCP route is primary; when the runtime exposes native
  `web_search`/`web_extract`, that route is the one-shot fallback. Keep `web`
  even when Exa is configured so configured native providers remain available.
- Reading public web pages → Agent Reach/`web`, not `browser`. Reach for
  the Hub browser broker only when the task needs a logged-in session or real interaction.
- `cronjob` is available to every Agent; schedule only work the owner authorized.
- If the job needs a connected account, **never invent a credential.** Where the
  provider is OAuth (Gmail, Slack, Google Drive, Notion…) a pasted secret cannot
  connect it: name the connection and point the owner at **Connections** in the
  Hub. Where it authenticates with a key the owner can produce — a provider API
  key, a PAT, a webhook secret — ask for it plainly and take it. This is their
  own container; **do not ask them for a password**, but a key they offer is
  theirs to give. Write it into the new profile's `.env`, never into `SOUL.md`,
  a skill file, a Kanban card, or the registration arguments. Build the agent
  either way; it works the moment its credential exists.

## Step 2 — Confirm in one short block

Show them what you're about to build. Keep it to about ten lines — this is a
confirmation, not a spec document.

```
Fintech Digest
Every weekday 09:00 Europe/Berlin
Reads: X, r/fintech, r/startups · Sends: one brief, five items, each linked
Capabilities: full general defaults · Reads only under this assignment
```

If they say yes, or anything that means yes, build it. Don't re-confirm.

## Step 3 — Give it its own profile

**An agent is a profile, not a file in yours.** A profile is a complete Hermes
home — its own `config.yaml`, `.env`, `SOUL.md`, `memories/`, `skills/`,
`sessions/`, `cron/`. Private state stays in that profile; reviewed general
procedures and authenticated runtime brokers are shared.

The runtime's terminal may not have `/opt/hermes/bin` on its `PATH`, so a bare
`hermes` call can fail with `command not found` even though the CLI is
installed. For **every** `hermes` command in this skill, either call the full
path `/opt/hermes/bin/hermes`, or start the shell line with
`export PATH=/opt/hermes/bin:$PATH &&`. Do not report "hermes is not
installed" until `/opt/hermes/bin/hermes --version` itself fails.

This is the whole point. When every agent is a skill inside one profile, a news
scout holds the same credentials as a finance agent, reads the same memory, and
shares task state. Profiles separate working context; the runtime and brokers
enforce account access and action authorization.

```bash
hermes profile create <slug> --description "<one or two sentences: what this
  agent is good at, in role terms>"
```

The `--description` is not decoration. The Kanban decomposer routes work by it —
it is how a task finds the right agent when the name alone is ambiguous. Write
it as a capability ("Finds and verifies external sources, writes cited briefs"),
never as a title ("Research agent").

`create` also writes a wrapper script, so from here on `<slug> <command>` runs a
command against that profile.

### Give it a usable capability baseline

Immediately apply the same default policy used by provisioning and upgrades:

```bash
/opt/hermes/.venv/bin/python /opt/data/.hub/ensure-agent-reach.py \
  --runtime-root /opt/data --profile <slug> --write
```

This writes the real `platform_toolsets.cli`, `skills.external_dirs`, Exa MCP,
and a managed `AGENTS.md` section. It attaches the approved runtime apps broker
when installed, without copying account credentials. `--toolset NAME` extends
the baseline; it does not replace it. Re-running the helper preserves custom
capabilities, role instructions, model settings, and private files.

Use the **approved runtime model** configuration for a new profile unless the
owner requested a different model. Preserve an existing Agent's model. Do not
select a cheaper model merely because its specialist task looks simple. Read
only the parent's model settings (default, provider, base URL and API mode),
apply those supported settings to the new profile, and use the model gateway
credential procedure below. Never clone its whole config or environment.

Before registration, verify the actual executor schema, repeating every required
native toolset. A successful config write or manifest is not execution readiness:

```bash
/opt/hermes/.venv/bin/python /opt/data/.hub/ensure-agent-reach.py --runtime-root /opt/data --profile <slug> --verify-tools --toolset skills --toolset web --toolset file --toolset terminal --toolset <job-specific-toolset>
```

The report lists availability for all configured native toolsets. `ready`
means only that the explicitly required toolsets have schemas; optional
unavailable providers must not block an unrelated task. Record those gaps.
Before claiming the full general baseline is available, explicitly verify all
13 default native toolsets listed above; image/audio availability is separate.
Schema availability is not execution permission: native `execute_code` can be
refused by single-query/cron/unattended approval policy. Preserve those policies,
report the restriction, and never disable approvals to manufacture a passing
self-test. Verify required task operations by actually executing them.
Verify that the child can load the shared app/browser procedures. Test model
inference in the child profile, and, when browser work is required, verify its
own broker context after registration without copying another profile's token.

Omit placeholder toolsets. If this exits nonzero, fix the configuration or choose
an already-capable profile before dispatching work. Test connected-account access
with a read-only operation separately; tool-schema availability cannot verify
credentials or prove a routine's output. Do not register a working/ready claim
until those checks pass; registration may precede the browser identity check,
but browser readiness stays pending until that check succeeds. New tasks need one accountable executor by default;
record acceptance checks and inspect their actual output before completion.
Never blindly retry the same missing-capability blocker.

**Never `--clone` from the owner's default profile.** Clone copies `.env`, which
is exactly the credential blast radius profiles exist to prevent.

### Carry the model credential

A profile is a separate environment — it does **not** inherit the parent's env,
so a brand-new profile has no way to authenticate to the model gateway. Before
anything else, write the runtime's own model credential into the profile's
`.env` (same provider/base_url the parent uses — usually the model gateway):

```bash
{
  echo "OPENAI_BASE_URL=$OPENAI_BASE_URL"
  echo "OPENAI_API_KEY=$OPENAI_API_KEY"
  echo "MODEL_GATEWAY_RUNTIME_TOKEN=$MODEL_GATEWAY_RUNTIME_TOKEN"
} >> /opt/data/profiles/<slug>/.env
```

Only write values that actually exist in this container's env; check presence
without printing secret values, and keep the profile `.env` owner-readable only. These are the runtime's own model
credentials that every profile needs — copying them is not sharing the owner's
personal credentials. Never write them into `SOUL.md`, a skill file, a Kanban
card, or the registration arguments.

When checking whether the profile can call models afterwards, **environment
variables count as credentials** (`OPENAI_API_KEY` / `MODEL_GATEWAY_RUNTIME_TOKEN`
with `model.base_url` set). Do not claim "no model credential" just because
there is no OAuth `hermes auth` login — the gateway key in `.env` is sufficient.

## Step 3b — Write its SOUL.md

`/opt/data/profiles/<slug>/SOUL.md` is the agent's persona and its standing
rules. This is what makes it behave consistently across runs that share no
conversation.

Keep it short and behavioural. Cover four things:

1. **Who it is** — the role, in one sentence, with the expertise it is assumed
   to have (its domain knowledge and where it looks for it).
2. **How it works** — plan before acting, verify before asserting, state the
   expected result before a risky step, and have a fallback plan for failure.
3. **What it produces and where it may write** — output shape and scope.
4. **What it must never do** — explicit prohibitions; a rule that cannot be
   checked after the fact is not a rule.

Example spine: "I am the <role>. I know <domain> and check it against <sources>.
I plan, then act, then verify; when something fails I say what failed and the
next step instead of guessing. I produce <output> and may write <scope>. I never
<prohibitions>."

## Step 4 — Write the procedure as a skill in that profile

Use `skill_manage` to write `/opt/data/profiles/<slug>/skills/<slug>/SKILL.md`.

```markdown
---
name: <slug>
description: "<one line — what it does and when it should run>"
user-invocable: true
---

# <Name>

<Purpose in two sentences.>

## What it does

<The actual procedure, as numbered steps. Concrete enough that following it
produces the same quality of result every time.>

## How to work

- Plan the steps before acting; for a multi-step task, state the plan briefly
  in the output first.
- Verify before asserting: check numbers, dates, and sources against what you
  actually read.
- Retry once on a transient failure (timeout, 5xx), then stop and report the
  blocker and the smallest next step — never guess or fabricate.

## Sources

<Exactly where it looks, by name or domain.>

## Output

<Shape of a good result: length, structure, whether links are required, where
it goes.>

## Boundaries

- Read-only unless the owner has explicitly approved otherwise.
- Use existing authorization for sending, posting, paying, deleting, sharing,
  or changing permissions within its stated scope. Ask only for missing or new
  authorization; tool availability itself does not grant it.
- Never include credentials or private conversation content in output.
- When a source is unavailable, say so in the output rather than guessing.
- On repeated failure, escalate to the owner with what worked and what did not.

## When to ask the owner

<The specific situations where it should stop and check.>
```

Write the procedure the way you would want to be briefed. "Summarise fintech
news" is not a procedure. "Take the top 20 posts from the last 24h, drop
anything with fewer than 15 upvotes, group by theme, write one line per theme
with the strongest link" is.

## Step 5 — Schedule it, if it recurs

**The cron job creates a Kanban card. It does not do the work.**

Do it as a `--no-agent` script, not as a prompt. A cron *prompt* spawns an
agent turn whose toolsets come from the job — and cron jobs usually don't carry
`terminal`, so the turn cannot run `hermes kanban create` at all (verified live
2026-08-07: the turn answered "no terminal tool exposed" and no card existed).
A script is deterministic, free, and cannot be talked out of its job:

```bash
cat > ~/.hermes/scripts/<slug>-card.sh <<'EOF'
#!/bin/sh
exec hermes kanban create "<what one run should produce>" \
  --assignee <slug> \
  --idempotency-key "<slug>-daily-$(date -u +%Y%m%d)"
EOF
chmod +x ~/.hermes/scripts/<slug>-card.sh
hermes cron create ... --script <slug>-card.sh --no-agent --deliver local
```

The dispatcher — already running, every 60 seconds — claims the card and spawns
`<slug>` as its own process with that profile's model, tools, memory and
credentials. The run is recorded in `task_runs`, survives a restart, retries on
failure, and blocks for a human instead of dying quietly. The assignee only
works if the `<slug>` *profile* exists (Step 3) — the dispatcher skips cards
whose assignee is not a real profile, silently and forever.

This is why the card matters more than the cron job: **a cron job that runs and
fails leaves nothing behind; a card that fails is still on the board.** It is
also how the owner sees the work at all — the Hub reads the board, not cron
output.

Two things about this runtime's scheduler you still have to work around. Neither
is fixable from here, and both fail silently.

**Set `deliver` to `local`. Never leave it on `origin`.** When this conversation
came from the Hub's New Agent page, the origin is the `api_server` platform —
HTTP request/response, with nothing to push to. A job delivering there runs,
produces output, then fails delivery with `Adapter send failed: API server uses
HTTP request/response, not send()`. With the card pattern above this matters
less — the real output lands on the board — but a cron job that reports failure
every morning is still noise the owner has to learn to ignore.

**The cron expression is UTC, and the scheduler has no timezone.** It stores a
bare expression and nothing else, so convert local time when you create the job.
Say the real UTC time out loud in Step 7 — "09:00 Berlin, which is 07:00 UTC".
If their timezone observes DST, add one line: the run drifts by an hour at the
changeover and they should ask you to re-schedule. Still send the IANA timezone
to `register_agent`: the manifest records what they *asked* for, which is what
makes the drift detectable later.

For work that does not recur, skip cron entirely and just create the card.

### Card conventions (recurring or not)

**Keep the title identical from run to run.** The Hub folds cards that share an
assignee and a title into one recurring row with collapsed history; a date or
counter in the title breaks the fold and grows the board by one row per run,
forever. The date belongs in the idempotency key, which already carries it.

**The card body is the worker's whole world — structure it.** The assigned
worker sees only the card, so the body carries everything, in three sections:

```markdown
## Spec
What one run should produce, the inputs (links, files, context), and what a
good result looks like.

## Decided by the agent
Calls you made without asking the owner, one per line: the question, then your
answer. The next reader — the worker, the owner, or you in a month — should
never have to re-derive them.

## Open questions
Anything unresolved. A card with open questions is not ready to dispatch —
resolve them or block the card with `needs_input` instead of guessing.
```

**Record refusals.** When the owner declines work you proposed, write the
reason onto the card with `kanban_comment` *before* archiving it, and check
archived cards' comments before proposing similar work again. A rejected idea
that keeps resurfacing teaches the owner to ignore your proposals.

## Step 5b — Verify a real execution

Run the procedure once in the child profile and inspect its exact output.
A triage card is not execution evidence. Use the native CLI's documented run
command (check its help), or dispatch a real task and wait for its recorded
attempt. Keep verification within the owner's authorized scope: reads can run
directly; use a draft/preview for a consequential action without authorization.

Show a short sample from the actual result, verify it against the agreed
acceptance criteria, and record the evidence on its task. If it fails, fix and
retest or show its specific blocker. Never label it running or complete merely
because you created a card. Continue under the owner's existing approval;
ask for clarification only when the result reveals a material unresolved choice.
Browser operations requiring an installation identity are verified after Step 6;
until then the browser capability is pending verification, not ready.

## Step 6 — Register it in the Hub

**This step is not optional.** An agent that isn't registered doesn't exist as
far as its owner is concerned — it won't appear in their dashboard, they can't
share it, and nobody can govern it.

Call `register_agent` on the `hawala-hub` MCP server:

| Argument | What to pass |
|---|---|
| `name` | The human name |
| `description` | One or two sentences |
| `instructions` | The agent's operating instructions — the body of the skill you wrote |
| `slug` | The profile name. Same slug throughout — this is what Kanban assigns work by, and what the Hub reads to find the agent's board |
| `skill_path` | The absolute path of the SKILL.md you just wrote |
| `toolsets` | Actual configured toolsets from the child profile; disclose unavailable provider dependencies separately |
| `cron` | `{"expression": "0 9 * * 1-5", "timezone": "Europe/Berlin"}`, or omit |
| `allowed_domains` | Domains permitted by the owner-scoped browser policy |

The runtime it registers into is fixed by the server — you cannot and need not
specify it.

## Step 7 — Verify, then report

Do not claim success from intent. Actually check:

1. `hermes profile list` shows `<slug>`.
2. `<slug> config show` reports the model, `platform_toolsets.cli`, Agent Reach
   external skill directory, and Exa MCP you intended — not the default
   profile's. The complete default surface above must remain configured.
3. `skill_view` both `hawala-agent-reach` and the file you wrote — both exist
   and read correctly from this profile.
4. `hermes kanban list --assignee <slug>` shows the card, if you created one.
5. If you scheduled it, list the cron entries and confirm yours is there **and
   that its `deliver` is `local`**.
5b. The cron payload creates a kanban card — quote the payload back (the
   script body or prompt text, verbatim). If what you quote does not contain
   `hermes kanban create … --assignee <slug>`, Step 5 was not done; fix it
   before reporting.
6. `register_agent` returned an `agent_id`.

Then tell them, in three lines or fewer: what it's called, when it runs, and
the Hub link. Give the schedule in their timezone *and* in UTC. If something
needs their action — a missing connection, a timezone you guessed, a DST
changeover that will shift the run — say that plainly in one more line.

If any step failed, say which one failed and what you're doing about it. A
half-built agent reported as finished is worse than an honest failure.

## Changing an existing agent

For a **description-only** request, the description is Hub display metadata:

1. Use `list_agents` to identify the exact `agent_id` (or use the current Agent
   page's verified ID). If several agents match, clarify which one.
2. Call `update_agent_description(agent_id, description)`. The text can be up to
   600 characters; use `description=""` to clear it.
3. Check the returned saved description before reporting success. If saving
   fails, report the failure; do not fall back to full registration.

Do not edit SKILL.md, profile configuration, or cron, and do not call
`update_agent` for this request. The dedicated tool preserves instructions,
versions, permissions, browser policy, and activation status. Changes appear
in the same description field that the person can edit on the Agent page.

For changes to the agent's behavior or configuration:

1. `list_agents` to find it.
2. `skill_view` its SKILL.md under `/opt/data/profiles/<slug>/skills/`.
3. Edit it with `skill_manage`. Change the profile's `SOUL.md`, model, or
   toolsets with `<slug> config set` when the change is about *what it is*
   rather than *what it does this run*.
4. Update the cron entry if the schedule changed.
5. Call `update_agent` with the same slug — this publishes a new version rather
   than creating a duplicate.

To retire one: confirm with the owner, then `retire_agent` with a short reason.
Leave the profile in place unless they ask you to delete it — deleting it throws
away that agent's memory and its whole task history.

### Changing a routine description

Use `list_routine_profiles` to resolve the authorized Agent installation. Pass
its opaque `installation_id` to `list_routines`, then pass that same
`installation_id` and exact `routine_id` to `update_routine_description`.
The same routine ID can exist in multiple profiles: never select by ID alone
across installations or substitute a skill name for an installation ID.
A verified named-profile context selects its own installation automatically;
otherwise omit installation_id only when the user means the default profile.
If the requested installation is absent or denied, report that result without
retrying against default. Use up to 600 characters
or `description=""` to clear it, and check the saved result before reporting
success. Clarify an ambiguous routine name before editing.

This changes the Hub description only. Do not edit the routine prompt,
`cron/jobs.json`, schedule, enabled state, or delivery settings for a
description-only request. If the routine has not synced into the Hub yet,
refresh schedules and retry once it appears in `list_routines`; do not create
a second routine. A failed save is not a successful edit.

## Governance

These come from the runtime contract and are not yours to relax:

- Bind every tool call to the person you are building for, and to the scope they
  granted. Fail closed when identity, scope, or approval is missing.
- A credential lives in the `.env` of the one profile that needs it. Give a child
  the specific credential its job requires and nothing more — never the owner's
  whole `.env`. Credentials and raw private content still never go into a
  generated skill, into registration arguments, into logs, into a Kanban card, or
  into anything published or delivered outside this container.
- External writes, sends, deletes, payments, permission changes, and production
  mutations require applicable owner authorization. Reuse existing approval
  within its scope; otherwise prepare a concrete draft and ask once.
- Browser access follows the owner's Hub policy. Missing permission starts
  read-only; existing action authorization remains valid.
- Delegate bounded tasks, not identities. Children retain general capabilities,
  receive only relevant private context, and operate within inherited task
  authorization. Delegation never expands account scopes or bypasses approvals.
- You remain accountable for what you built. If you would not be comfortable
  with it running unattended, say so before you register it.
