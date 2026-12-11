// `staging-service.mjs smoke <installation>`: the staging smoke suite (what the `smoke-tests` job
// of .github/workflows/deploy-staging.yml runs) against one installation, with the agent's staging
// smoke token. Side effects are injected (fetch, run, preparePlaywright) for
// staging-service.test.mjs; staging-service.mjs wires the real ones.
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
  let status, reason;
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
      // Never follow a redirect: it would carry the token to another origin.
      redirect: 'error',
      signal: AbortSignal.timeout(timing(env).requestMs),
    });
    status = response.status;
    // The refusal reason, redacted before it is cut so no token fragment survives.
    reason = out.clean((await response.text()).replace(/\s+/g, ' ')).slice(0, 200);
  } catch (error) {
    out.warn(`Could not reach ${api}: ${error.message}`);
    return EXIT.ERROR;
  }
  if (status === 401) {
    out.warn(
      `${target.name} refuses the smoke token (HTTP 401: ${reason}). It may not be registered there. Smoke tests not run.`
    );
    return EXIT.REFUSED;
  }
  out.say(
    `Smoke token check on ${target.name}: HTTP ${status}. Running tests/smoke against ${app}`
  );
  const cli = preparePlaywright();
  if (!cli) return EXIT.ERROR;
  const childEnv = {
    ...env,
    SMOKE_TEST_URL: app,
    SMOKE_TEST_API_URL: api,
    SMOKE_TEST_TOKEN: token,
  };
  for (const name of WITHHELD) delete childEnv[name];
  return run([cli, 'test', `--config=${SMOKE_CONFIG}`, '--trace=off', ...passThrough], childEnv);
}
