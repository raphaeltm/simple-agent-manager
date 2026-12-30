// The CLI owns one sign-in for the whole suite. Test contexts borrow Playwright storageState;
// only this owner revokes the server session, after the child (including retries) has exited.
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { sessionCleanup } from '../../tests/smoke/helpers/session-cleanup.mjs';
import { EXIT, timing } from './staging-service-lib.mjs';

export const SMOKE_CONFIG = 'tests/smoke/playwright.config.ts';
export const MANAGED_SECRET_PLACEHOLDER = '__SAM_SEC';
const REPO = fileURLToPath(new URL('../..', import.meta.url));
// Workers receive the signed-in state, never the source credentials or a second auth route.
const WITHHELD = ['SAM_OIDC_TOKEN', 'SAM_PLAYWRIGHT_PRIMARY_USER', 'SMOKE_TEST_TOKEN'];

/** Use the already-installed Playwright, without adding a deploy-script dependency. */
export async function createSmokeRequest(cli) {
  const { request } = await import(pathToFileURL(join(dirname(cli), 'index.mjs')).href);
  return request.newContext();
}

/** Configured auth wins; workload identity is never a fallback after a refused stored token. */
function authentication(target, env) {
  const mode = env.SMOKE_AUTH_MODE || target.smokeAuth?.mode || 'token';
  if (mode === 'workload-identity') {
    const targetUser = env.SMOKE_AUTH_TARGET || target.smokeAuth?.target;
    if (!env.SAM_OIDC_TOKEN || !targetUser)
      throw new Error(
        'Workload smoke requires SAM_OIDC_TOKEN and SMOKE_AUTH_TARGET (or smokeAuth.target in the registry).'
      );
    return {
      route: 'workload-identity-login',
      body: { token: env.SAM_OIDC_TOKEN, target: targetUser },
    };
  }
  if (mode !== 'token') throw new Error('SMOKE_AUTH_MODE must be token or workload-identity.');
  const token = env.SMOKE_TEST_TOKEN || env.SAM_PLAYWRIGHT_PRIMARY_USER;
  if (!token)
    throw new Error(
      'Set SMOKE_TEST_TOKEN or SAM_PLAYWRIGHT_PRIMARY_USER (the staging smoke token).'
    );
  if (token.startsWith(MANAGED_SECRET_PLACEHOLDER))
    throw new Error(
      'Run through exec_with_secrets with secretNames: ["SAM_PLAYWRIGHT_PRIMARY_USER"].'
    );
  return { route: 'token-login', body: { token } };
}

export async function smoke(
  target,
  passThrough,
  { env, out, run, preparePlaywright, createRequest = createSmokeRequest }
) {
  let auth;
  try {
    auth = authentication(target, env);
  } catch (error) {
    out.warn(error.message);
    return EXIT.USAGE;
  }
  out.secret(auth.body.token);
  out.secret(env.DEPLOY_CHECK_HEADER_VALUE);
  const app = `https://app.${target.baseDomain}`;
  const api = `https://api.${target.baseDomain}`;
  // Prepare the browser before spending a short-lived workload token or minting a session.
  const cli = preparePlaywright();
  if (!cli) return EXIT.ERROR;
  let interrupted = 0;
  const onInterrupt = () => {
    interrupted ||= 130;
  };
  const onTerminate = () => {
    interrupted ||= 143;
  };
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onTerminate);
  let request;
  let cleanup;
  let directory;
  let code = EXIT.OK;
  const headers = env.DEPLOY_CHECK_HEADER_VALUE
    ? { 'x-sam-deploy-check': env.DEPLOY_CHECK_HEADER_VALUE }
    : {};
  try {
    request = await createRequest(cli);
    const response = await request.fetch(`${api}/api/auth/${auth.route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      data: auth.body,
      maxRedirects: 0,
      timeout: timing(env).requestMs,
    });
    const setCookie = response.headers()['set-cookie'] || '';
    if (response.ok() || setCookie) {
      // Register before JSON parsing, serialization or launching the child can fail.
      cleanup = sessionCleanup(api, setCookie, async (url, init) => {
        const result = await request.fetch(url, {
          method: init.method,
          headers: { ...init.headers, ...headers },
          data: init.body,
          maxRedirects: 0,
          timeout: timing(env).requestMs,
        });
        return { ok: result.ok(), status: result.status(), json: () => result.json() };
      });
    }
    // Login bodies contain identity and cookies. Never print them, even on a refusal.
    if (!response.ok()) {
      out.warn(
        `${target.name} refuses smoke sign-in (HTTP ${response.status()}). Smoke tests not run.`
      );
      code = EXIT.REFUSED;
    } else if ((await response.json()).success !== true) {
      throw new Error('Smoke sign-in did not succeed');
    } else if (!interrupted) {
      const scratch = resolve(REPO, '.tmp');
      mkdirSync(scratch, { recursive: true });
      directory = mkdtempSync(join(scratch, 'smoke-auth-'));
      chmodSync(directory, 0o700);
      const state = join(directory, 'primary.json');
      // Native Playwright serialization; never included in the test output/artifact directory.
      await request.storageState({ path: state });
      chmodSync(state, 0o600);
      // A stop may arrive while Playwright writes state. Retire the session without
      // starting new work; finally still removes the private directory.
      if (interrupted) return interrupted;
      const childEnv = {
        ...env,
        SMOKE_TEST_URL: app,
        SMOKE_TEST_API_URL: api,
        SMOKE_AUTH_STATE: state,
      };
      for (const name of WITHHELD) delete childEnv[name];
      out.say(`Smoke sign-ins: primary=1 (${auth.route}); running tests/smoke against ${app}`);
      code = await run(
        [cli, 'test', `--config=${SMOKE_CONFIG}`, ...passThrough, '--trace=off'],
        childEnv
      );
    }
  } catch {
    // Playwright's raw errors can contain credential-bearing headers, bodies and call logs.
    out.warn('Smoke sign-in, state preparation or test process failed. No auth details retained.');
    code = EXIT.ERROR;
  } finally {
    try {
      if (cleanup) {
        await cleanup();
        out.say('Smoke run server session revoked and verified absent.');
      }
    } catch (error) {
      out.warn(error.message); // sessionCleanup only throws sanitized diagnostics.
      code ||= EXIT.ERROR;
    } finally {
      if (directory) rmSync(directory, { recursive: true, force: true });
      await request?.dispose().catch(() => undefined);
      process.off('SIGINT', onInterrupt);
      process.off('SIGTERM', onTerminate);
    }
  }
  return code || interrupted;
}
