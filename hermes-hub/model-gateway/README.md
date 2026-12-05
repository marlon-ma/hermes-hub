# Hermes Model Gateway

The Model Gateway separates runtime data isolation from inference billing.
Company and Personal containers receive different opaque runtime tokens while
the company provider credential remains only in the gateway service.

The gateway deliberately accepts only model inference endpoints, strips the
runtime Authorization header, injects the company service-account key, applies
a per-runtime rate limit, and writes metadata-only audit logs. Request and
response bodies are never logged.

Personal provider overrides are represented in Supabase and served by the
**single** credential broker, `runtime-worker/model_credential_broker.py`
(bring-your-own-key): the Hub's `/api/model-connections` posts the owner's key
to the broker (loopback, service-token auth), the broker validates it against
the provider's own /models endpoint and stores it as a 0600 file under a 0700
host directory, returning an opaque reference. `write-runtime-routes.py` writes
that reference onto the runtime's route as `broker_reference` with
`model_source: personal`, and the gateway resolves it back to a key per request
(`resolve_personal_upstream`), sending that runtime's traffic to the provider
host from its in-code `PERSONAL_PROVIDER_UPSTREAMS` allowlist. The company
credential is never in scope on the personal path, so the two keys cannot meet;
a personal route the gateway cannot resolve fails closed with 503 rather than
falling through to the company key.

Routed today: DeepSeek, OpenAI, OpenRouter, and Anthropic — all reachable over
the OpenAI wire (Anthropic via its OpenAI SDK compatibility layer, which drops
prompt caching and ignores `response_format`/tool `strict`; see gateway.py).
Google/Gemini keys are stored under the same custody but stay
stored-but-unrouted, since Gemini is not OpenAI-wire on this path. Routes
without an override keep `model_source: company` and behave exactly as before.

**Every personal provider host must also appear in
`MODEL_GATEWAY_ALLOWED_UPSTREAM_HOSTS`** — that allowlist gates company and
personal upstreams alike, and an unlisted host 503s the request.

> A second, file-reading custody path (`model-gateway/model_credential_broker.py`
> on :9124, plus `PersonalCredentialStore`/`PERSONAL_MODEL_PROVIDERS` in the
> gateway) shipped in parallel with this one and was retired on 2026-08-07.
> Their provider lists had already drifted far enough that DeepSeek was
> storable but unroutable. Do not reintroduce a second path.

For the pilot, run `install-company-credential.py` in an interactive terminal.
It hides the key while it is entered and atomically installs
`model-gateway.env` with mode `0600`. Then run `activate-pilot.sh` and start the
Compose profile with `docker compose --profile model-gateway up -d`.
Activation refuses to modify either runtime until a non-empty company
service-account key and approved model id exist.
