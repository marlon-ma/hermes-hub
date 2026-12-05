# Hawala Jev decision layer

A Hermes plugin that gives every Hawala runtime bounded, calibrated decisions
from TypeSafe's Jev (a System One model: no text, no chain of thought, only
typed judgments with probabilities). The host model keeps planning, tool
execution and accountability; Jev is the instrument it consults for one narrow
question at a time.

## What it registers

| Surface | Kind | What it does |
|---|---|---|
| `jev_decide` | tool (toolset `jev`) | Up to 16 `noul` / `choice` / `score` questions over supplied evidence. Returns each answer with `confidence`, `probabilities` and a `needs_review` flag. |
| `jev_route` | tool (toolset `jev`) | One `choice` over 2-64 candidates: which Agent owns a Kanban card, which team owns a case. Returns `selected`, `probability`, `confidence`, `needs_review`. |
| `pre_tool_call` gate | hook, **off by default** | Asks Jev whether a listed tool call is irreversible or externally visible. `approval` mode hands high-probability calls to Hermes' own approval gate; `advisory` only writes a receipt. It never blocks. |
| `skill/SKILL.md` | skill (`hawala/jev`) | Teaches the agent when to ask, how to write a criteria set, and how to read a flagged answer. |

Every successful envelope carries `advisory_only: true` and
`execution_authorized: false`. Jev output is never permission for anything.

## Safety invariants

1. **No credential in the plugin, no credential in the container.** Transport
   is resolved per call through Hermes' secret scope. A Hawala runtime holds
   only its opaque `MODEL_GATEWAY_RUNTIME_TOKEN` and reaches
   `<OPENAI_BASE_URL>/systemone` on the model gateway, which injects the
   company decision credential (`DECISION_MODEL_API_KEY`, or legacy `TYPESAFE_API_KEY`). A standalone install (a laptop) sets
   `TYPESAFE_API_KEY` in its profile `.env` and goes direct over HTTPS.
2. **Tools hide when unconfigured.** `check_fn` returns false without a
   transport. A runtime with a gateway token still exposes `jev_*`; if that
   gateway has no decision upstream configured, calls return a typed 503 error.
3. **Evidence is filtered before egress.** A state that contains a private key,
   JWT, provider key or bearer token is refused locally (`secret_pattern`);
   emails and Luhn-valid card numbers are replaced with typed tokens. Same
   shapes as `lib/redaction-patterns.ts`.
4. **Fail open, never closed.** Network errors, timeouts, contract drift and a
   missing transport all return `None` from the gate and a typed error from
   the tools. The host's own approval rules are untouched.
5. **Receipts, not transcripts.** `$HERMES_HOME/jev/receipts.jsonl` (0600,
   rotates at 5 MB) records model id, transport, latency, answer values and
   confidences. It never records the state that was sent.
6. **The contract is enforced twice.** Requests are validated before the round
   trip (question count, option/level bounds, 32 KB state); responses are
   validated against the questions asked, so a choice outside `criteria` is a
   `contract_error`, not a decision.

## Configuration (`plugins.entries.hawala-jev.settings`)

| Key | Default | Meaning |
|---|---|---|
| `model` | `jev-latest` | Alias or pinned model id (pin after calibrating on your own labelled examples). |
| `endpoint` | derived | Override the System One URL. |
| `timeout_seconds` | `8` | Tool request timeout (1-60). |
| `review_threshold` | `0.6` | Choice/score confidence below this is `needs_review`. |
| `gate_mode` | `off` | `off`, `advisory`, `approval`. |
| `gate_tools` | terminal, execute_code, write_file, patch, delete_file, send_message | Tool names the gate looks at. |
| `gate_threshold` | `0.8` | Noul probability at which a gated call escalates. |
| `gate_timeout_seconds` | `3` | Gate timeout; a timeout is a pass-through. |

Turn the gate on for one runtime:

```bash
hermes config set plugins.entries.hawala-jev.settings.gate_mode approval
hermes gateway restart     # supervised, from outside a turn
```

## Layout

```
agent-plugins/hawala-jev/
  plugin.yaml                # manifest + config schema
  hermes_plugin/__init__.py  # register(ctx): tools, optional gate
  jev_decisions/             # stdlib package: contract, client, redact, tools, gate, receipts
  skill/SKILL.md             # installed at /opt/data/skills/hawala/jev/SKILL.md
  tests/                     # unittest; PYTHONPATH=. python3 -m unittest discover -s tests -t .
```

The runtime layout is flattened to `/opt/data/plugins/hawala-jev/{__init__.py,
plugin.yaml, jev_decisions/}` by `provision-employee-runtimes.py` (new
runtimes) and `reconcile-personal-runtimes.py` + `ensure-hawala-jev.py`
(existing containers). Both install the files root-owned and read-only.

## Standalone Hermes (laptop, `~/.hermes`)

```bash
mkdir -p ~/.hermes/plugins/hawala-jev
cp -r hermes_plugin/__init__.py plugin.yaml jev_decisions ~/.hermes/plugins/hawala-jev/
# flatten: the entrypoint must sit at ~/.hermes/plugins/hawala-jev/__init__.py
mv ~/.hermes/plugins/hawala-jev/hermes_plugin/__init__.py ~/.hermes/plugins/hawala-jev/__init__.py 2>/dev/null || true
hermes config set plugins.enabled '[hawala-jev]'   # or append to the existing list
# put TYPESAFE_API_KEY=... in ~/.hermes/.env (or the profile's .env)
```

## Test

```bash
PYTHONPATH=. python3 -m unittest discover -s tests -t . -p 'test_*.py'
```

### Shared browser and runtime gateway

The gateway accepts both `/v1/systemone` (authenticated runtime, company-paid)
and `/v1/browser/decisions` (dedicated company browser service identity).
`DECISION_MODEL_URL` and `DECISION_MODEL_API_KEY` configure their shared upstream.
With OpenRouter, the default `jev-latest` alias resolves to `typesafe/jev-1.13`;
`DECISION_MODEL` on the gateway can override that alias. Explicit model IDs are
preserved. Legacy direct TypeSafe `TYPESAFE_API_KEY` / `JEV_UPSTREAM_BASE_URL`
settings remain supported when the canonical URL/key settings are both unset.
