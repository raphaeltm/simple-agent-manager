import { defineConfig } from '@playwright/test';

/**
 * Playwright config for staging smoke tests.
 * Runs against a live deployment (not a local dev server).
 *
 * Required environment variables:
 * - SMOKE_TEST_URL: Base URL of the app (e.g., https://app.sammy.party)
 * - SMOKE_TEST_API_URL: Base URL of the API (e.g., https://api.sammy.party)
 * - SMOKE_AUTH_STATE: CLI-owned native storageState (standard staging command), or
 * - SMOKE_TEST_TOKEN: A valid smoke test auth token for a direct Playwright invocation
 */
export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  outputDir: '../../.codex/tmp/smoke-test-results',
  fullyParallel: false,
  forbidOnly: true,
  retries: 1,
  workers: 1,
  reporter: process.env.CI ? 'github' : 'list',
  timeout: 30_000,
  use: {
    baseURL: process.env.SMOKE_TEST_URL || 'https://app.sammy.party',
    // The staging CLI owns this run's session. Playwright loads a fresh, isolated context
    // from the same signed-in state for every test, including after worker restarts.
    storageState: process.env.SMOKE_AUTH_STATE,
    // Authenticated smoke traces also record the login body and session cookie, so always off.
    // A trace records every request's headers and the options passed to route.fetch() and
    // request.fetch(), so with the deploy-check header configured it would write the secret into
    // trace.zip. GitHub log masking does not reach files, so protected runs record no trace.
    trace: 'off',
    screenshot: 'only-on-failure',
    browserName: 'chromium',
    viewport: { width: 1280, height: 800 },
    // The deploy-check header reaches browser traffic only through request interception
    // (tests/smoke/fixtures.ts), and Playwright cannot intercept requests the app's service worker
    // handles. With the header configured, block service workers so every request is intercepted.
    serviceWorkers: process.env.DEPLOY_CHECK_HEADER_VALUE ? 'block' : 'allow',
  },
  // No webServer — tests run against a live deployment
});
