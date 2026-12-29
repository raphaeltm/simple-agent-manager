import type { BrowserContext, Page } from '@playwright/test';

import { deployCheckFetch } from '../deploy-check';
import { sessionCleanup } from './session-cleanup.mjs';

const ownedSessions = new WeakMap<BrowserContext, Array<() => Promise<void>>>();

/** Called by the smoke context fixture before Playwright closes the context, even on failure. */
export async function cleanupSmokeSessions(context: BrowserContext): Promise<void> {
  const sessions = ownedSessions.get(context) ?? [];
  ownedSessions.delete(context);
  const failures: string[] = [];
  for (const cleanup of sessions) {
    try {
      await cleanup();
    } catch (error) {
      failures.push(error instanceof Error ? error.message : 'Smoke session cleanup failed');
    }
  }
  if (failures.length) throw new Error(failures.join('\n'));
}

/**
 * Open the app with this run's signed-in state, or sign in for a direct spec run.
 *
 * The staging CLI's native storageState is loaded by the config and borrowed across specs;
 * its owner revokes it after the whole run. Without that state (or with an explicit token),
 * context.request signs in and the smoke fixture owns cleanup, even if navigation fails.
 *
 * Returns the authenticated page ready for use.
 */
export async function loginWithToken(
  context: BrowserContext,
  options?: {
    apiUrl?: string;
    appUrl?: string;
    token?: string;
    waitUntil?: 'networkidle' | 'domcontentloaded';
  }
): Promise<Page> {
  const apiUrl = options?.apiUrl || process.env.SMOKE_TEST_API_URL || 'https://api.sammy.party';
  const appUrl = options?.appUrl || process.env.SMOKE_TEST_URL || 'https://app.sammy.party';
  const token = options?.token || process.env.SMOKE_TEST_TOKEN;

  if (!process.env.SMOKE_AUTH_STATE && !token) {
    throw new Error(
      'SMOKE_TEST_TOKEN environment variable is required. ' +
        'Generate one from Settings → Test Tokens in the app.'
    );
  }

  // Under the standard staging command Playwright already loaded the run's storageState.
  // These contexts borrow the session; only the CLI may revoke it after the entire suite.
  // Keep the explicit-token path for tests whose purpose is a fresh sign-in/another identity.
  if (!process.env.SMOKE_AUTH_STATE || options?.token) {
    // Playwright's context.request shares the browser cookie jar. Register ownership before
    // parsing/asserting/navigating: each of those can fail after the server created the session.
    const response = await deployCheckFetch(context.request, `${apiUrl}/api/auth/token-login`, {
      method: 'POST',
      data: { token },
      headers: { 'Content-Type': 'application/json' },
    }).catch(() => {
      throw new Error('Smoke token login request failed');
    });
    const setCookie = response.headers()['set-cookie'] || '';
    if (response.ok() || setCookie) {
      registerSmokeSession(context, apiUrl, setCookie);
    }
    // Login bodies contain identity and a cookie. Never include them in an assertion or trace.
    if (!response.ok()) throw new Error(`Smoke token login failed: HTTP ${response.status()}`);
    const body = await response.json().catch(() => {
      throw new Error('Smoke token login response was not JSON');
    });
    if (body?.success !== true) throw new Error('Smoke token login did not succeed');
  }

  // Create a page and navigate to the app
  const page = await context.newPage();
  await page.goto(appUrl, { waitUntil: options?.waitUntil ?? 'networkidle', timeout: 15_000 });

  return page;
}

const DEFAULT_SMOKE_CLEANUP_TIMEOUT_MS = 10_000;

export function smokeCleanupTimeoutMs(): number {
  const value = Number(process.env.SMOKE_CLEANUP_TIMEOUT_MS);
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_SMOKE_CLEANUP_TIMEOUT_MS;
}

/** Register a newly issued smoke/workload login immediately, before any assertion or navigation. */
export function registerSmokeSession(
  context: BrowserContext,
  apiUrl: string,
  setCookie: string
): void {
  const cleanup = sessionCleanup(apiUrl, setCookie, async (url, init) => {
    const result = await deployCheckFetch(context.request, url, {
      method: init.method,
      headers: init.headers,
      data: init.body,
      timeout: smokeCleanupTimeoutMs(),
    });
    return { ok: result.ok(), status: result.status(), json: () => result.json() };
  });
  const sessions = ownedSessions.get(context) ?? [];
  sessions.push(cleanup);
  ownedSessions.set(context, sessions);
}

/** Two bounded requests per owned login, plus one request budget for teardown overhead. */
export function smokeCleanupBudgetMs(context: BrowserContext): number {
  return ((ownedSessions.get(context)?.length ?? 0) * 2 + 1) * smokeCleanupTimeoutMs();
}
