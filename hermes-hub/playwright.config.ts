import { defineConfig, devices } from "@playwright/test";

// Browser tests live under e2e/ (the pnpm test glob only covers lib/**/*.test.ts,
// so the Node test runner and Playwright never pick up each other's files).
// Base URL comes from HERMES_E2E_BASE_URL so the same suite can point at a local
// dev server or a staging deployment. Browsers are NOT downloaded at install
// time; run `pnpm exec playwright install chromium` once before running e2e.
const baseURL = process.env.HERMES_E2E_BASE_URL ?? "http://localhost:3000";

export default defineConfig({
  testDir: "e2e",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL,
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
