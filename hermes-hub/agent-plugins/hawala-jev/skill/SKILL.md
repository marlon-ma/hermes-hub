---
name: hawala-jev
description: "Bounded decisions with TypeSafe Jev through the jev_decide and jev_route tools: classify, triage, rank, route a task to an Agent, or check a claim against evidence you already hold. Use when a small semantic judgment would otherwise cost a full reasoning pass, and when you want a calibrated probability rather than a guess."
user-invocable: false
---

> **Language**: answer in whatever language the person is writing to you in.

# Decisions with Jev

Jev is a System One model: it does not write text or reason in steps. It
returns typed judgments with probabilities over evidence you give it. You stay
the planner; Jev is the instrument you consult for one bounded question.

## When to reach for it

- **Routing**: which Agent should own a Kanban card, which team a support
  case belongs to, which playbook applies. Use `jev_route` with the candidates
  you got from `list_agents` or the playbook index.
- **Triage**: is this urgent, is this a duplicate, does this need a person.
  Ask a `noul`.
- **Scoring**: severity, relevance, quality against explicit ordered levels.
  Ask a `score`.
- **Claim check**: does the evidence support the statement. Put the evidence
  in `state`, the statement in `instructions`, ask a `noul`.

Do not use it to generate content, to fetch facts it has not been shown, or
as permission for anything. `execution_authorized` is always false.

## Writing a good question

1. `state` is evidence only. Summarize long transcripts first (32 KB limit).
   Never include credentials, tokens, or private keys; the tool refuses them.
2. One judgment per question. "Is it urgent AND is it billing" is two nouls.
3. Criteria are the whole answer space. For `choice`, describe each option so
   they do not overlap. For `score`, levels are ordered and concrete.
4. Batch independent questions in one `jev_decide` call; it is one round trip.

## Reading the answer

- `noul` near 0.5 is genuine uncertainty, not "medium". Treat it as unknown.
- `choice` and `score` carry `confidence`; below the threshold the answer is
  marked `needs_review`. Do not automate on a flagged answer: say what Jev
  found and ask the owner, or gather more evidence and ask again.
- Keep the returned `model` id when you report a decision so it can be
  audited; receipts are kept locally without the evidence.

## Example: route a card

```json
{"task": "Customer says payouts to Nigeria fail since Tuesday; three tickets today.",
 "candidates": [
   {"id": "payments-ops", "description": "Payout rails, provider incidents, settlement"},
   {"id": "support-triage", "description": "First response, grouping, reply drafts"},
   {"id": "growth", "description": "Referrals, campaigns, onboarding funnels"}],
 "min_confidence": 0.7}
```

If `needs_review` is true, do not dispatch silently; surface the two leading
probabilities and let the owner choose.
