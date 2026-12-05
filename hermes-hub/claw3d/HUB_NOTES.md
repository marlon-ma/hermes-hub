# Claw3D vendoring notes

Vendored copy of [Claw3D](https://github.com/iamlukethedev/Claw3D) at upstream
sha `0565b789` (MIT — `LICENSE` kept in place). It runs as the hub's fifth
service: served same-origin behind Caddy under `/office3d`, embedded in the
hub's `/office` page via iframe. Deploy runbook:
`../docs/runbooks/OFFICE3D_DEPLOY.md`.

## What we dropped

- Upstream git history (plain file copy, no submodule).
- README marketing images.

## Local patches (the complete list)

Everything below diverges from upstream `0565b789`. When touching these files,
keep the divergence minimal and listed here.

| File | Change |
|---|---|
| `server/hub-office-adapter.js` | **NEW.** Multi-tenant WS gateway (port 18790): verifies the hub's HMAC `hubToken` in the connect frame, routes each user to their hermes runtime from `HERMES_RUNTIME_TARGETS_FILE`. |
| `server/access-gate.js` | HMAC mode: accepts the hub-minted `hubToken` in addition to `STUDIO_ACCESS_TOKEN`. |
| `server/studio-settings.js` | Reads upstream gateway settings from env, not only `~/.openclaw/claw3d/settings.json`. |
| `src/lib/gateway/GatewayClient.ts` | Ingests `?hubToken=...` from the iframe URL and sends it in the connect frame. |
| `src/lib/gateway/proxy-url.ts` | Prefixes the browser WS URL with `NEXT_PUBLIC_BASE_PATH`. |
| `server/index.js` | Routes both the bare and base-path-prefixed `/api/gateway/ws` to the proxy. |
| `server/gateway-proxy.js` | Base-path-aware WS route; `UPSTREAM_ALLOWLIST` required in production. |
| `next.config.ts` | `basePath: process.env.NEXT_PUBLIC_BASE_PATH \|\| ""`. |
| `src/lib/hub/base-path-shim.ts` | **NEW.** Runtime base-path shim for client-side absolute URLs (`/api/*`, `/office-assets/*`). |
| `src/instrumentation-client.ts` | **NEW.** Imports the shim; runs in the browser before app code (a server-component layout import would keep it out of the client bundle). |
| `src/app/layout.tsx` | Brand face: display + body use the hub's Nexa (`public/fonts/Nexa-*.ttf`) instead of Bebas Neue / IBM Plex Sans, so the embed reads as one product. Mono stays IBM Plex Mono — the log/terminal/ledger panels are column-aligned. Metadata title/description are ours. |
| `public/fonts/Nexa-*.ttf` | **NEW.** Copy of the hub's brand face, so the office builds standalone. |
| `src/lib/studio/settings.ts`, `src/features/retro-office/RetroOffice3D.tsx`, `src/features/office/components/panels/SettingsPanel.tsx` | Default office title `Luke Headquarters` → `Stack Headquarters`. |
| `src/features/agents/components/AgentCreateWizardModal.tsx`, `src/features/agents/components/AgentIdentityFields.tsx` | Agent-name placeholder `e.g. Luke` → `e.g. Saad`. |
| `src/lib/office/call/mock.ts` | Demo call script no longer speaks as the upstream author. |
| `src/features/onboarding/useOnboardingState.ts` | `NEXT_PUBLIC_OFFICE_ONBOARDING=off` suppresses upstream's setup wizard, which otherwise covers the embedded office with prerequisites and gateway-dialling steps. Unset = upstream behaviour. |
| `src/features/retro-office/objects/musalla.tsx` (**NEW**), `core/constants.ts`, `core/geometry.ts`, `core/persistence.ts`, `core/furnitureDefaults.ts`, `RetroOffice3D.tsx` | Musalla (prayer room): the small room by the entrance, which upstream ships as the art room, refurnished with procedural prayer rugs, a mihrab and a wudu bench. Seeded + migrated like the gym and QA lab, so saved layouts gain the room without being reset. |
| `src/lib/office/floors.ts` | `NEXT_PUBLIC_OFFICE_FLOORS` allowlist. Upstream enables a demo Lobby plus a runtime floor per backend; the hub sets `hermes-first` so the building has only the floor with a gateway behind it. Unset = upstream behaviour. |
| `.env.example` | Appended "Hub deployment (office3d)" section. |
| `HUB_NOTES.md` | **NEW.** This file. |

## Upstream refresh procedure

1. Fetch the new upstream tree, copy it over this directory (minus `.git`,
   README images), and update the sha at the top of this file.
2. Replay every patch in the table above — diff each listed file against the
   pre-refresh state and re-apply our side.
3. Verify:

   ```bash
   npm ci
   NEXT_PUBLIC_BASE_PATH=/office3d npm run build
   npm run lint
   ```

4. Smoke: start `server/index.js` with the office3d env
   (see `../docs/runbooks/OFFICE3D_DEPLOY.md`), load `/office3d`, and confirm
   the browser opens `wss://<host>/office3d/api/gateway/ws` and the adapter
   accepts the hub token.

## Attribution we deliberately keep

`src/lib/skills/catalog.ts` credits `iamlukethedev` as the author of the
todo-board, task-manager and soundclaw skills. Those are genuinely upstream's
work and the credit stays: renaming the product is ours to do, removing
authorship is not. `LICENSE` (MIT) stays in place for the same reason.
