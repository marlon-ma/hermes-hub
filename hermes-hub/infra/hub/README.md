# DigitalOcean Hermes Hub

Run Hermes Hub on the same Droplet as the runtime containers. Only Caddy ports
80/443 are public. Next.js listens on `127.0.0.1:3000`; every Hermes runtime
continues to listen on its own `127.0.0.1` port.

## DNS and HTTPS

A domain is not required for an initial IP/HTTP smoke test. Production should
use a stable HTTPS hostname for browser cookies and Supabase/OAuth redirect
URLs. Reuse the existing domain by adding an `A` record such as:

```text
hermes.example.com -> DROPLET_PUBLIC_IPV4
```

Install Caddy, copy `Caddyfile.example` to `/etc/caddy/Caddyfile`, and reload
Caddy after DNS resolves.

## Hub service

1. Deploy the repository to `/home/hermes/hermes-hub/current`.
2. Install production dependencies and run `pnpm build`.
3. Create `/home/hermes/.config/hermes-hub/hub.env` as user `hermes`, mode
   `0600`, using `.env.example`.
4. Generate `/home/hermes/.config/hermes-hub/runtime-targets.json` with
   `runtime-worker/write-runtime-targets.py`. Keep it mode `0600`.
5. Copy `hermes-hub.service` to `/etc/systemd/system/`, then enable and start it.
6. Set Supabase Site URL to `https://hermes.example.com` and allow
   `https://hermes.example.com/auth/callback`.

The target file is keyed by the opaque `runtime_id` stored in Supabase. The Hub
does an exact authenticated access lookup, then sends chat content only to the
matching loopback address. Do not put chat bodies, runtime API keys, or Docker
ports in Supabase.

## Release smoke contract

`smoke-test.py --chat` exercises the same exact-once path as the browser. It
loads the authenticated user's single active membership, derives the
membership-scoped recovery principal, sends one UUID command id, parses the
SSE stream through `assistant.completed`, and then checks the command-specific
GET with that same id, conversation, workspace, and principal. A stream alone
is never success: the authoritative ledger must return `succeeded` with the
durable probe reply. `uncertain`, a missing durable result, an identity
mismatch, or a command that remains pending all fail the release gate without
issuing a second command id.

Smoke output is metadata-only. It reports phases, classifications, HTTP
statuses, and booleans; it never prints the probe text, reply, auth token,
cookie, recovery principal, or command id.
