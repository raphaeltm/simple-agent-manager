// `staging-service.mjs smoke <installation>`: the staging smoke suite (tests/smoke) against one
// installation, with the agent's staging
// smoke token. Side effects are injected (fetch, run, preparePlaywright) for
// staging-service.test.mjs; staging-service.mjs wires the real ones.
import { sessionCleanup } from '../../tests/smoke/helpers/session-cleanup.mjs';
import { EXIT, timing } from './staging-service-lib.mjs';

export const SMOKE_CONFIG = 'tests/smoke/playwright.config.ts';
/** A SAM managed secret's variable holds this placeholder until exec_with_secrets injects it. */
export const MANAGED_SECRET_PLACEHOLDER = '__SAM_SEC';
/** Variables that never reach Playwright or the test code it runs. */
const WITHHELD = ['SAM_OIDC_TOKEN'];

/**
 * Checks the token against the installation, prepares Playwright, then runs the suite. The token
 * reaches Playwright only through its environment; traces are off because a trace records the
 * token-login request body (tests/smoke/helpers/auth.ts).
 */
export async function smoke(target, passThrough, { env, fetch, out, run, preparePlaywright }) {
  const token = env.SMOKE_TEST_TOKEN || env.SAM_PLAYWRIGHT_PRIMARY_USER;
  if (!token) {
    out.warn('Set SMOKE_TEST_TOKEN or SAM_PLAYWRIGHT_PRIMARY_USER (the staging smoke token).');
    return EXIT.USAGE;
  }
  if (token.startsWith(MANAGED_SECRET_PLACEHOLDER)) {
    out.warn(
      'The smoke token variable holds a SAM placeholder. Run this through exec_with_secrets with secretNames: ["SAM_PLAYWRIGHT_PRIMARY_USER"].'
    );
    return EXIT.USAGE;
  }
  out.secret(token);
  out.secret(env.DEPLOY_CHECK_HEADER_VALUE);
  const app = `https://app.${target.baseDomain}`;
  const api = `https://api.${target.baseDomain}`;
  // Finish the preflight session before browser preparation or the child suite can fail/stop.
  // Ordinary SIGINT/SIGTERM during bounded network requests defer exit until finally completes.
  let interrupted = 0;
  const onInterrupt = () => {
    interrupted ||= 130;
  };
  const onTerminate = () => {
    interrupted ||= 143;
  };
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onTerminate);
  let cleanup;
  let code = EXIT.OK;
  try {
    const response = await fetch(`${api}/api/auth/token-login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(env.DEPLOY_CHECK_HEADER_VALUE
          ? { 'x-sam-deploy-check': env.DEPLOY_CHECK_HEADER_VALUE }
          : {}),
      },
      body: JSON.stringify({ token }),
      redirect: 'error',
      signal: AbortSignal.timeout(timing(env).requestMs),
    });
    const setCookie = response.headers.get('set-cookie') || '';
    if (response.ok || setCookie) {
      cleanup = sessionCleanup(api, setCookie, (url, init) =>
        fetch(url, {
          ...init,
          headers: {
            ...init.headers,
            ...(env.DEPLOY_CHECK_HEADER_VALUE
              ? { 'x-sam-deploy-check': env.DEPLOY_CHECK_HEADER_VALUE }
              : {}),
          },
          redirect: 'error',
          signal: AbortSignal.timeout(timing(env).requestMs),
        })
      );
    }
    // The response body contains identity and a cookie: never print or retain it.
    await response.body?.cancel();
    if (!response.ok) {
      out.warn(
        `${target.name} refuses the smoke token (HTTP ${response.status}). Smoke tests not run.`
      );
      code = EXIT.REFUSED;
    }
  } catch {
    out.warn(`Smoke token check on ${target.name} failed. Smoke tests not run.`);
    code = EXIT.ERROR;
  } finally {
    try {
      if (cleanup) {
        await cleanup();
        out.say('Smoke preflight server session revoked and verified absent.');
      }
    } catch (error) {
      out.warn(error.message); // sessionCleanup only throws sanitized diagnostics.
      code = code || EXIT.ERROR;
    } finally {
      process.off('SIGINT', onInterrupt);
      process.off('SIGTERM', onTerminate);
    }
  }
  if (code || interrupted) return code || interrupted;
  out.say(`Smoke token check on ${target.name} passed. Running tests/smoke against ${app}`);
  const cli = preparePlaywright();
  if (!cli) return EXIT.ERROR;
  const childEnv = {
    ...env,
    SMOKE_TEST_URL: app,
    SMOKE_TEST_API_URL: api,
    SMOKE_TEST_TOKEN: token,
  };
  for (const name of WITHHELD) delete childEnv[name];
  return run([cli, 'test', `--config=${SMOKE_CONFIG}`, ...passThrough, '--trace=off'], childEnv);
}
