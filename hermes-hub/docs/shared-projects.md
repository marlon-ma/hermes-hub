# Shared projects

A conversation is a project. A project can be shared with named people or with
the whole company. This document records the decisions behind that, because
several of them look arbitrary until you know what they are protecting.

## The constraint everything else follows from

A personal runtime container authenticates with **one `api_key` covering the
whole container**. Anything holding that key can list and read every session in
it. The `hub_{mode}_{hash}_` session-id prefix is a *display filter*, not a
permission boundary — `listRuntimeConversations` uses it to decide what to show
you, and it stops nothing.

The real boundary is Hub-side. `resolveAuthorizedRuntime` looks up
`(organization_id, user_id, workspace_mode)` in `runtime_workspace_access`, and
only then learns a loopback address from a 0600 file on the host.

**Therefore a shared project can never be a live view into someone's container.**
Any credential that would let a recipient read one conversation would let them
read all of them. There is no per-session scope to hand out.

## Decisions

### 1. The container is an execution engine, not a system of record

A project has members; a container has one owner and one key. Both cannot be
true of the same object. So for shared projects the durable transcript lives in
Postgres, and the container only *runs* turns.

When a member replies in a shared project, **their own runtime executes it, in
their own container**, and the result is appended to the shared thread. Nobody
ever reaches into anybody else's container. The trust boundary is untouched;
collaboration happens one level up.

Private conversations are unaffected — they stay container-backed.

### 2. Chat content in Postgres is allowed *when the user shares it*

`infra/hub/README.md` says "Do not put chat bodies, runtime API keys, or Docker
ports in Supabase." Read in context that paragraph is about the **default data
path**: chat must not accumulate in Postgres as a matter of course, and the Hub
must route content to a loopback address rather than store it.

It is not an absolute prohibition, and the codebase proves it —
`company_learning_candidates.sanitized_content` has always been chat content in
Postgres. Sharing is an explicit, per-conversation, user-initiated act, and that
act is the authorization.

What survives from the original caution: **the sharer may not know what is in
their own transcript.** Consenting to share "the corridor runbook discussion"
does not amount to consenting to share the API key someone pasted in message 12.
So `redactContent()` (now `lib/hermes/redaction.ts`, shared by both) runs on share too —
as a *warning*, not a gate. The sharer sees what was detected and chooses.

### 3. "Share with the company" and "Submit to Company Brain" are two actions

Not because of where the bytes live, but because **"readable" and "asserted as
company truth" are different grants**.

- **Share** — people can read the thread. Saad does not answer from it.
- **Submit to Company Brain** — the content becomes something the agent asserts.
  Goes through the existing pipeline: `redactContent()` →
  `company_learning_candidates` (with `sensitive_data_detected` /
  `redaction_summary`) → human review → versioned, hash-pinned
  `company_brain_releases`.

One person can decide the first. The second changes the answer every employee
gets, which is why it has a reviewer in the middle. That pipeline already exists
end to end (`components/company-publish-dialog.tsx` →
`/api/company-learning/candidates` → `submitCompanyLearningCandidate`); today it
is only reachable per-message, and should also be reachable per-project.

### 4. Two delivery channels, chosen by audience

- **Named recipients** → the project lands in the recipient's **My Saad chat
  list**. Being named is itself the signal, so it arrives where they actually
  work rather than somewhere they have to remember to look.
- **Whole company** → the project is listed under `/agents?scope=company`,
  beside the company services. (Office was folded into the agent directory; the
  old `/office` path redirects there.) Listed, never pushed. Without this split,
  fifty people sharing four projects each buries everyone under two hundred rows
  in their own sidebar.

Either workspace can be the *source*: a user may share an Ask Hawala
conversation or a My Saad conversation. The destination is always the
recipient's **My Saad**, never their Ask Hawala list — Ask Hawala is the shared
company brain, and a private thing someone handed you does not belong in it.
`app/(hub)/home/page.tsx` skips the delivery query outright in the company
workspace rather than filtering afterwards, so the intent stays legible.

Two consequences fall out of putting deliveries in My Saad:

**Receiving requires a My Saad.** It is not automatic — that is what the setup
wizard is for. A share aimed at someone who has not created one is held pending
and delivered once they do, rather than rejected. That also gives creating a My
Saad a concrete reason beyond "you might like it".

**One list, two backing stores.** The recipient's own conversations are backed
by their container; delivered projects are backed by Postgres. They must be
visually distinguishable — a delivered project shows its origin (`Shared by
Marlon · 14 messages`) and never mimics an ordinary conversation, because until
phase 2 it cannot be continued the way one can.

## What a recipient can and cannot see

| Can see | Cannot see |
| --- | --- |
| The project thread shared with them | Any other conversation of the owner's |
| Who shared it, and when | The owner's container, or that one exists |
| Replies from other members | Anything shared after their access is revoked |

A recipient reads rows in Postgres scoped by RLS. There is no code path from a
share to a runtime address.

## Open questions

- **Notification.** Nothing tells a recipient a project was shared. There is a
  `.nav-badge` style but no event source behind it. Needs its own design.
- **Phase 2 write-back.** Decision 1 describes two-way replies; the first
  implementation ships read-only shared threads. Making replies execute in the
  replier's runtime and append to the shared thread touches the streaming chat
  path and is deliberately staged after the read path is proven.
