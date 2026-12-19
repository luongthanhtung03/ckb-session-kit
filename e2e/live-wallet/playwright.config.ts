import { defineConfig, devices } from "@playwright/test";

/**
 * Live checks of the demo WITH a wallet, on CKB testnet: they open sessions,
 * pay, and close them again, spending the smoke funder's testnet CKB. Opt-in
 * only, never part of `npm run e2e` (that config matches *.e2e.ts; these are
 * *.live.ts, and this config refuses to run without LIVE_WALLET=1):
 *
 *   npm run build:demo
 *   LIVE_WALLET=1 SMOKE_KEY_FILE=../../ckb-session-kit/.env.smoke npm run e2e:live-wallet
 *
 * Playwright starts `next start` on LIVE_PORT (default 3488) for the run and
 * stops it afterwards. The wallet is injected by the test (wallet.ts); the demo
 * itself is the production build, unchanged. Each scenario waits out the
 * deadline's 24-block rate limit, so each takes a few minutes (/listen about 4)
 * and a full run about half an hour; `-g` runs one.
 */
if (process.env.LIVE_WALLET !== "1") {
  throw new Error("e2e/live-wallet spends testnet CKB: set LIVE_WALLET=1 (and SMOKE_KEY_FILE) to run it");
}

const port = Number(process.env.LIVE_PORT ?? 3488);

export default defineConfig({
  testDir: ".",
  testMatch: "*.live.ts",
  outputDir: "test-results",
  // One wallet, one browser profile, real blocks: one at a time.
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 25 * 60_000,
  expect: { timeout: 60_000 },
  reporter: [["list"]],
  use: {
    baseURL: `http://localhost:${port}`,
    actionTimeout: 60_000,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    ...devices["Desktop Chrome"],
  },
  webServer: {
    command: `npx next start -p ${port}`,
    cwd: "../../demo",
    url: `http://localhost:${port}/`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
