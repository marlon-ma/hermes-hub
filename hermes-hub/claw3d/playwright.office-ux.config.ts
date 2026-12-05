import { defineConfig } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Local fixture gateway; no external runtime is used.
const STUB_GATEWAY_URL = "ws://127.0.0.1:18802";

// A writable state dir outside the repo: the real /api/studio route serves and
// persists settings here (the shared tests/fixtures/openclaw-empty-state dir
// must stay empty).
const STATE_DIR = path.join(os.tmpdir(), "claw3d-office-ux-e2e-state");
fs.mkdirSync(STATE_DIR, { recursive: true });

// Keep this fixture out of the general gateway-less E2E configuration.
process.env.CLAW3D_E2E_OFFICE_UX_GATEWAY = "1";

export default defineConfig({
  timeout: 90_000,
  testDir: "./tests/e2e",
  testMatch: /office-ux\.spec\.ts/,
  use: {
    // "localhost", not 127.0.0.1: the office dials its gateway proxy at the
    // page origin (ws://<host>/api/gateway/ws), and Chrome on macOS has been
    // seen hanging WebSocket upgrades addressed to 127.0.0.1 while the same
    // endpoint connects fine via localhost.
    baseURL: "http://localhost:3202",
    // Reuse the system Chrome so the journey runs without a Playwright
    // browser download; set CLAW3D_E2E_SYSTEM_CHROME=0 to use the default
    // downloaded chromium instead.
    ...(process.env.CLAW3D_E2E_SYSTEM_CHROME === "0" ? {} : { channel: "chrome" as const }),
  },
  webServer: {
    command: "PORT=3202 npm run dev",
    port: 3202,
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
    env: {
      ...process.env,
      OPENCLAW_STATE_DIR: STATE_DIR,
      NEXT_PUBLIC_GATEWAY_URL: "",
      CLAW3D_GATEWAY_URL: STUB_GATEWAY_URL,
      CLAW3D_GATEWAY_TOKEN: "",
      CLAW3D_GATEWAY_ADAPTER_TYPE: "demo",
    },
  },
});
