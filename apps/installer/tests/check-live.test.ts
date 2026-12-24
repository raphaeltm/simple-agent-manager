import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../scripts/git-head.mjs', () => ({ checkedOutCommit: () => 'd'.repeat(40) }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});
const ORIGIN = 'https://sam-installer-self-hosted.acme.workers.dev';
interface Options {
  sha?: string;
  oauthConfigured?: boolean;
  fullInstaller?: boolean;
  redirectUri?: string;
  clientId?: string;
  startStatus?: number;
  /** Where Cloudflare sends the sign-in request; null sends no Location. */
  cloudflare?: string | null;
  /** Health responses that still report the previous commit. */
  staleHealthChecks?: number;
  timeoutMs?: string;
  pollMs?: string;
  origin?: string;
  /** Cloudflare answers the installer's address with a bot challenge. */
  challenged?: boolean;
  /** A 403 HTML page that is not a Cloudflare challenge. */
  forbidden?: boolean;
  apiBuildSha?: string;
  apiBootstrap?: boolean;
  apiMissingSecret?: boolean;
  /** Which Worker the custom domain leads to. */
  domainService?: string;
  /** Which Worker the hostname route leads to; null means there is no such route. */
  routeScript?: string | null;
  workersDevEnabled?: boolean;
  /** Sign-in attempts answered 503 before the secret has reached that edge. */
  unconfiguredStarts?: number;
  /** How many times sign-in answers 500 first: its Durable Object is not reachable yet. */
  failingStarts?: number;
  /** How many times sign-in answers 404 first: that edge does not serve the Worker yet. */
  notServedStarts?: number;
  /** Where the installer sends the sign-in; null sends no Location. */
  startLocation?: string | null;
  /** INSTALLER_EXPECTED_MODE; unset means the default, full. */
  expectedMode?: string;
  /** INSTALLER_EXPECTED_ORIGIN; unset means the address recorded on the Worker is followed. */
  expectedOrigin?: string;
  /** INSTALLER_REQUIRE_PUBLIC_CHECK. */
  requirePublicCheck?: string;
  /** Called with each request to the installer's own address as it starts and ends. */
  trace?: (event: string) => void;
  /** How long /health takes to answer, in ms. */
  healthDelayMs?: number;
}
async function check(options: Options = {}) {
  const logs: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => {
    logs.push(line);
  });
  vi.stubEnv('CLOUDFLARE_API_TOKEN', 'DEPLOY_TOKEN');
  vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'a'.repeat(32));
  vi.stubEnv('INSTALLER_ENVIRONMENT', '');
  vi.stubEnv('GITHUB_SHA', '');
  vi.stubEnv('INSTALLER_READY_TIMEOUT_MS', options.timeoutMs ?? '0');
  vi.stubEnv('INSTALLER_READY_POLL_MS', options.pollMs ?? '1');
  vi.stubEnv('INSTALLER_EXPECTED_MODE', options.expectedMode ?? '');
  vi.stubEnv('INSTALLER_EXPECTED_ORIGIN', options.expectedOrigin ?? '');
  vi.stubEnv('INSTALLER_REQUIRE_PUBLIC_CHECK', options.requirePublicCheck ?? '');
  let staleHealthChecks = options.staleHealthChecks ?? 0;
  let unconfiguredStarts = options.unconfiguredStarts ?? 0;
  let failingStarts = options.failingStarts ?? 0;
  let notServedStarts = options.notServedStarts ?? 0;
  const deployedOrigin = options.origin ?? ORIGIN;
  const authorize = new URL('https://dash.cloudflare.com/oauth2/auth');
  authorize.search = new URLSearchParams({
    client_id: options.clientId ?? 'client',
    redirect_uri: options.redirectUri ?? `${ORIGIN}/oauth/callback`,
  }).toString();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init: RequestInit = {}) => {
      const url = new URL(String(input));
      if (url.hostname === 'api.cloudflare.com') {
        const host = new URL(deployedOrigin).hostname;
        const result = (value: unknown) => Response.json({ success: true, result: value });
        if (url.pathname.endsWith('/workers/domains')) {
          const all = [
            { hostname: 'install.unrelated.example', service: 'sam-installer-self-hosted' },
            { hostname: host, service: options.domainService ?? 'sam-installer-self-hosted' },
          ];
          const hostname = url.searchParams.get('hostname');
          const service = url.searchParams.get('service');
          const matching = all.filter(
            (domain) =>
              (!hostname || domain.hostname === hostname) &&
              (!service || domain.service === service)
          );
          // The real list is paginated. A request that does not name both the hostname and
          // the Worker gets a first page that does not reach this installer's entry.
          return result(hostname && service ? matching : matching.slice(0, 1));
        }
        if (url.pathname === '/client/v4/zones')
          return result([{ id: 'z'.repeat(32), name: url.searchParams.get('name') }]);
        if (url.pathname.endsWith('/workers/routes'))
          return result([
            { pattern: `*.${host.replace(/^install\./, '')}/*`, script: 'sam-api' },
            ...(options.routeScript === null
              ? []
              : [
                  {
                    pattern: `${host}/*`,
                    script: options.routeScript ?? 'sam-installer-self-hosted',
                  },
                ]),
          ]);
        if (url.pathname.endsWith('/subdomain'))
          return result({ enabled: options.workersDevEnabled ?? true });
        return Response.json({
          success: true,
          result: {
            bindings: [
              { name: 'APP_ORIGIN', type: 'plain_text', text: deployedOrigin },
              {
                name: 'BUILD_SHA',
                type: 'plain_text',
                text: options.apiBuildSha ?? 'd'.repeat(40),
              },
              ...(options.apiBootstrap
                ? []
                : [{ name: 'INSTALL_SOURCE_COMMIT', type: 'plain_text', text: 'd'.repeat(40) }]),
              { name: 'OAUTH_CLIENT_ID', type: 'secret_text' },
              ...(options.apiMissingSecret
                ? []
                : [{ name: 'OAUTH_CLIENT_SECRET', type: 'secret_text' }]),
            ],
          },
        });
      }
      if (url.hostname === 'dash.cloudflare.com')
        return new Response(null, {
          status: 302,
          headers:
            options.cloudflare === null
              ? {}
              : {
                  Location:
                    options.cloudflare ?? 'https://dash.cloudflare.com/login?login_challenge=x',
                },
        });
      if (url.origin !== deployedOrigin) throw new Error(`Unexpected request to ${url.origin}`);
      if (options.challenged || options.forbidden)
        return new Response('<html>Just a moment...</html>', {
          status: 403,
          headers: {
            'content-type': 'text/html; charset=UTF-8',
            ...(options.challenged ? { 'cf-mitigated': 'challenge' } : {}),
          },
        });
      options.trace?.(`${url.pathname} start`);
      if (url.pathname === '/health' && options.healthDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.healthDelayMs));
        options.trace?.('/health end');
      }
      if (url.pathname === '/health')
        return Response.json({
          sha: staleHealthChecks-- > 0 ? 'c'.repeat(40) : (options.sha ?? 'd'.repeat(40)),
          oauthConfigured: options.oauthConfigured ?? true,
        });
      if (url.pathname === '/api/config')
        return Response.json({ fullInstaller: options.fullInstaller ?? true });
      if (url.pathname === '/oauth/start' && init.method === 'POST') {
        if (new Headers(init.headers).get('Origin') !== deployedOrigin)
          return Response.json({ error: 'Forbidden' }, { status: 403 });
        if (notServedStarts-- > 0) return new Response('', { status: 404 });
        if (failingStarts-- > 0) return new Response('error code: 1101', { status: 500 });
        if (unconfiguredStarts-- > 0)
          return Response.json(
            { error: 'Cloudflare sign-in is not configured yet.' },
            { status: 503 }
          );
        return new Response(null, {
          status: options.startStatus ?? 303,
          headers:
            options.startLocation === null
              ? {}
              : { Location: options.startLocation ?? authorize.toString() },
        });
      }
      throw new Error(`Unexpected installer path ${url.pathname}`);
    })
  );
  await import('../scripts/check-live.mjs');
  return logs.join('\n');
}
/**
 * Runs a check on a clock the test owns. The tests that count requests inside a window need
 * it: a real timer can fire a millisecond before the clock reaches the deadline (seen in CI
 * on 2026-12-24), and one more request then starts just inside the window.
 */
async function checkOnControlledClock(options: Options) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
  let settled = false;
  const run = check(options).finally(() => {
    settled = true;
  });
  // Observed here so the rejection is never unhandled while the clock is being advanced.
  run.catch(() => undefined);
  while (!settled) await vi.advanceTimersByTimeAsync(10);
  return run;
}
describe('live check of a deployed installer', () => {
  it('passes when the installer runs the checked-out commit and Cloudflare accepts its sign-in', async () => {
    expect(await check()).toContain(`Installer live at ${ORIGIN}`);
  });
  it.each([
    ['a stale commit', { sha: 'c'.repeat(40) }, 'is not ready'],
    ['missing OAuth secrets', { oauthConfigured: false }, 'is not ready'],
    ['bootstrap mode', { fullInstaller: false }, 'is not ready'],
    [
      'a callback on another address',
      { redirectUri: 'https://install.example.com/oauth/callback' },
      'client and callback',
    ],
    ['no client', { clientId: '' }, 'client and callback'],
    ['sign-in not redirecting', { startStatus: 200 }, 'client and callback'],
    [
      'Cloudflare rejecting the callback',
      { cloudflare: 'https://dash.cloudflare.com/oauth/error?error=invalid_request' },
      'did not accept this installer’s sign-in request (invalid_request)',
    ],
    [
      'Cloudflare rejecting the client',
      { cloudflare: 'https://dash.cloudflare.com/oauth/error?error=invalid_client' },
      'invalid_client',
    ],
  ] as const)('fails on %s', async (_label, options, message) => {
    await expect(check(options)).rejects.toThrow(message);
  });
  it('keeps polling until the new version is being served', async () => {
    expect(await check({ staleHealthChecks: 2, timeoutMs: '5000' })).toContain('Installer live');
  });
  it('gives up at its timeout even when the poll interval is far longer', async () => {
    await expect(
      check({ sha: 'c'.repeat(40), timeoutMs: '30', pollMs: '2147483647' })
    ).rejects.toThrow('is not ready');
  });
  it('starts no readiness probe once its window has ended', async () => {
    // Probes at 0 and 200 ms; the wait that follows ends the 300 ms window.
    await expect(
      checkOnControlledClock({ staleHealthChecks: 1e6, timeoutMs: '300', pollMs: '200' })
    ).rejects.toThrow('is not ready');
    const probes = vi
      .mocked(fetch)
      .mock.calls.filter(([input]) => String(input).endsWith('/health'));
    expect(probes).toHaveLength(2);
  });
  it('starts both requests of a probe together, so none starts after the window', async () => {
    // /health takes longer than the whole window. Its companion request must already be
    // on its way: started after it, it would be a new request once the window had ended.
    const events: string[] = [];
    await expect(
      check({
        sha: 'c'.repeat(40),
        timeoutMs: '5',
        healthDelayMs: 40,
        trace: (event) => events.push(event),
      })
    ).rejects.toThrow('is not ready');
    expect(events).toEqual(['/health start', '/api/config start', '/health end']);
  });
  it('starts no sign-in request once its window has ended', async () => {
    // Attempts at 0 and 200 ms; the wait that follows ends the 300 ms window.
    await expect(
      checkOnControlledClock({ unconfiguredStarts: 1e6, timeoutMs: '300', pollMs: '200' })
    ).rejects.toThrow('Sign-in did not redirect to Cloudflare (status 503)');
    const starts = vi
      .mocked(fetch)
      .mock.calls.filter(([input]) => String(input).endsWith('/oauth/start'));
    expect(starts).toHaveLength(2);
  });
  it('waits for sign-in to be configured at the edge it reaches', async () => {
    expect(await check({ unconfiguredStarts: 2, timeoutMs: '5000' })).toContain('Installer live');
    const starts = vi
      .mocked(fetch)
      .mock.calls.filter(([input]) => String(input).endsWith('/oauth/start'));
    expect(starts).toHaveLength(3);
  });
  it('waits out a 500 while a new installer’s session storage is not reachable yet', async () => {
    // Run 46662617791: sign-in answered 500 eleven seconds after a first deploy.
    expect(await check({ failingStarts: 2, timeoutMs: '5000' })).toContain('Installer live');
    const starts = vi
      .mocked(fetch)
      .mock.calls.filter(([input]) => String(input).endsWith('/oauth/start'));
    expect(starts).toHaveLength(3);
  });
  it('waits out a 404 from an edge that does not serve the new installer yet', async () => {
    // Run 46665404808: sign-in answered 404 four seconds after a first deploy.
    expect(await check({ notServedStarts: 2, timeoutMs: '5000' })).toContain('Installer live');
    const starts = vi
      .mocked(fetch)
      .mock.calls.filter(([input]) => String(input).endsWith('/oauth/start'));
    expect(starts).toHaveLength(3);
  });
  it('fails when sign-in keeps answering 404', async () => {
    await expect(check({ notServedStarts: 1e6, timeoutMs: '30' })).rejects.toThrow(
      'Sign-in did not redirect to Cloudflare (status 404)'
    );
  });
  it('fails when sign-in keeps answering 500', async () => {
    await expect(check({ failingStarts: 1e6, timeoutMs: '30' })).rejects.toThrow(
      'Sign-in did not redirect to Cloudflare (status 500)'
    );
  });
  it('gives sign-in its own window when the installer became ready late', async () => {
    // Two stale health answers use 400 of the 600 ms readiness window. Sharing it would
    // leave sign-in one retry, and it needs two here.
    expect(
      await check({ staleHealthChecks: 2, unconfiguredStarts: 2, timeoutMs: '600', pollMs: '200' })
    ).toContain('Installer live');
  });
  it('fails when sign-in stays unconfigured past the deadline', async () => {
    await expect(check({ unconfiguredStarts: 1e6, timeoutMs: '30' })).rejects.toThrow(
      'Sign-in did not redirect to Cloudflare (status 503)'
    );
  });
  it('reports what it last saw when the installer never converges', async () => {
    await expect(check({ sha: 'c'.repeat(40) })).rejects.toThrow(
      `expected=${'d'.repeat(40)} mode=full sha=${'c'.repeat(40)} oauthConfigured=true fullInstaller=true`
    );
  });
  it.each([
    [
      'the installer redirecting somewhere other than Cloudflare',
      { startLocation: 'https://evil.example/oauth2/auth?client_id=x' },
      'client and callback',
    ],
    [
      'the installer sending no redirect',
      { startLocation: null },
      'did not redirect to Cloudflare',
    ],
    ['Cloudflare sending no redirect', { cloudflare: null }, 'did not answer the sign-in request'],
    [
      'Cloudflare sending the request to an unknown page',
      { cloudflare: 'https://dash.cloudflare.com/somewhere-new' },
      'instead of its login page',
    ],
    [
      'a deployed address that is not a plain https origin',
      { origin: 'https://user@host.example/path' },
      'no deployed address',
    ],
    ['a non-numeric timeout', { timeoutMs: 'soon' }, 'INSTALLER_READY_TIMEOUT_MS must be'],
  ] as const)('fails on %s', async (_label, options, message) => {
    await expect(check(options)).rejects.toThrow(message);
  });
  it('never sends the API token to the installer or to Cloudflare’s sign-in', async () => {
    await check();
    const calls = vi.mocked(fetch).mock.calls;
    expect(calls.length).toBeGreaterThan(3);
    for (const [input, init] of calls) {
      const authorization = new Headers((init as RequestInit | undefined)?.headers).get(
        'Authorization'
      );
      expect(authorization).toBe(
        new URL(String(input)).hostname === 'api.cloudflare.com' ? 'Bearer DEPLOY_TOKEN' : null
      );
    }
  });
});
describe('the mode a deployment is expected to be in', () => {
  // A deploy that asked for bootstrap mode, or preserved one, is a successful deploy. The
  // check must not turn it red by demanding full mode (workflow input `mode`).
  it('accepts a bootstrap installer when bootstrap mode was asked for', async () => {
    const output = await check({
      expectedMode: 'bootstrap',
      fullInstaller: false,
      apiBootstrap: true,
    });
    expect(output).toContain(`Installer live at ${ORIGIN}`);
    expect(output).toContain('bootstrap mode');
  });
  it('fails when bootstrap mode was asked for and the installer is still full', async () => {
    await expect(check({ expectedMode: 'bootstrap' })).rejects.toThrow(
      'mode=bootstrap sha=' + 'd'.repeat(40) + ' oauthConfigured=true fullInstaller=true'
    );
  });
  it('takes a preserved bootstrap mode from the deployed settings', async () => {
    expect(
      await check({ expectedMode: 'preserve', fullInstaller: false, apiBootstrap: true })
    ).toContain('bootstrap mode');
  });
  it('takes a preserved full mode from the deployed settings', async () => {
    expect(await check({ expectedMode: 'preserve' })).toContain('full mode');
  });
  it.each([
    ['settings say full, pages say bootstrap', { fullInstaller: false }, 'mode=full'],
    ['settings say bootstrap, pages say full', { apiBootstrap: true }, 'mode=bootstrap'],
  ] as const)('fails a preserved mode when %s', async (_label, options, message) => {
    await expect(check({ expectedMode: 'preserve', ...options })).rejects.toThrow(message);
  });
  it('control: with nothing set, a bootstrap installer is still a failure', async () => {
    await expect(check({ fullInstaller: false, apiBootstrap: true })).rejects.toThrow('mode=full');
  });
  it('refuses a mode it does not know', async () => {
    await expect(check({ expectedMode: 'UNKNOWN' })).rejects.toThrow(
      'INSTALLER_EXPECTED_MODE must be full, bootstrap or preserve.'
    );
  });
});
describe('an installer that must be served at a given address', () => {
  it('fails when the Worker records another address, before any public request', async () => {
    await expect(check({ expectedOrigin: 'https://install.example.com' })).rejects.toThrow(
      `is deployed at ${ORIGIN}, not at the expected https://install.example.com`
    );
    const calls = vi.mocked(fetch).mock.calls.map(([input]) => new URL(String(input)).hostname);
    expect(calls).toEqual(['api.cloudflare.com']);
  });
  it('control: passes when the recorded address is the expected one', async () => {
    expect(await check({ expectedOrigin: ORIGIN })).toContain('Installer live');
  });
});
describe('an installer address that answers this client with a Cloudflare challenge', () => {
  const publicRequests = () =>
    vi.mocked(fetch).mock.calls.filter(([input]) => String(input).startsWith(ORIGIN));
  it('is verified through the Cloudflare API, and says sign-in was not exercised', async () => {
    const output = await check({ challenged: true });
    expect(output).toContain('Through the Cloudflare API: commit ' + 'd'.repeat(40));
    expect(output).toContain('Sign-in was not exercised');
    expect(output).toContain('its workers.dev address is enabled');
    expect(output).not.toContain('Installer live');
    // One probe: the health and config requests, started together. Nothing after it.
    expect(publicRequests().map(([input]) => new URL(String(input)).pathname)).toEqual([
      '/health',
      '/api/config',
    ]);
  });
  it('fails instead when the caller requires the public check', async () => {
    // The staging recipe: an API-only pass would not have exercised sign-in.
    await expect(check({ challenged: true, requirePublicCheck: 'true' })).rejects.toThrow(
      'INSTALLER_REQUIRE_PUBLIC_CHECK is set'
    );
  });
  it('control: requiring the public check changes nothing for an installer that answers', async () => {
    expect(await check({ requirePublicCheck: 'true' })).toContain('Installer live');
  });
  it.each([
    ['another commit', { apiBuildSha: 'c'.repeat(40) }, `BUILD_SHA=${'c'.repeat(40)}`],
    ['bootstrap mode', { apiBootstrap: true }, 'INSTALL_SOURCE_COMMIT=undefined'],
    ['a missing OAuth secret', { apiMissingSecret: true }, 'oauthSecrets=false'],
  ] as const)('fails when the API shows %s', async (_label, options, message) => {
    await expect(check({ challenged: true, ...options })).rejects.toThrow(message);
  });
  it('checks that a custom domain and its route lead to this installer', async () => {
    const output = await check({ challenged: true, origin: 'https://install.example.com' });
    expect(output).toContain('its custom domain and route lead to this Worker');
    const asked = vi
      .mocked(fetch)
      .mock.calls.map(([input]) => new URL(String(input)))
      .filter((url) => url.hostname === 'api.cloudflare.com')
      .map((url) => url.pathname + url.search);
    expect(asked).toEqual(
      expect.arrayContaining([
        // By hostname and Worker: the unfiltered list is paginated.
        expect.stringMatching(
          /\/workers\/domains\?hostname=install\.example\.com&service=sam-installer-self-hosted$/
        ),
        '/client/v4/zones?name=example.com',
        `/client/v4/zones/${'z'.repeat(32)}/workers/routes`,
      ])
    );
  });
  it.each([
    [
      'the custom domain leads to another Worker',
      { domainService: 'sam-api' },
      'customDomain=false route=true',
    ],
    [
      'the hostname route leads to another Worker',
      { routeScript: 'sam-api' },
      'customDomain=true route=false',
    ],
    ['the hostname route is missing', { routeScript: null }, 'customDomain=true route=false'],
  ] as const)('fails when %s', async (_label, options, message) => {
    await expect(
      check({ challenged: true, origin: 'https://install.example.com', ...options })
    ).rejects.toThrow(
      `install.example.com does not lead to installer sam-installer-self-hosted; ${message}`
    );
  });
  it('fails when a challenged workers.dev installer is not enabled there', async () => {
    await expect(check({ challenged: true, workersDevEnabled: false })).rejects.toThrow(
      'is not enabled on workers.dev'
    );
  });
  it('control: a 403 that is not a challenge is still a failure', async () => {
    await expect(check({ forbidden: true })).rejects.toThrow(
      'is not ready; status=403 type=text/html'
    );
  });
  it.each([
    ['bootstrap', { expectedMode: 'bootstrap', apiBootstrap: true }],
    ['the preserved mode, bootstrap', { expectedMode: 'preserve', apiBootstrap: true }],
  ] as const)('accepts a challenged installer in %s', async (_label, options) => {
    const output = await check({ challenged: true, ...options });
    expect(output).toContain('bootstrap mode, OAuth secrets present');
  });
  it('fails when a challenged installer asked for bootstrap mode still pins a source', async () => {
    await expect(check({ challenged: true, expectedMode: 'bootstrap' })).rejects.toThrow(
      `mode=bootstrap BUILD_SHA=${'d'.repeat(40)} INSTALL_SOURCE_COMMIT=${'d'.repeat(40)}`
    );
  });
  it('control: an installer that answers gets the full check, not the API shortcut', async () => {
    const output = await check();
    expect(output).toContain('Cloudflare accepts its sign-in client and callback');
    expect(output).not.toContain('Through the Cloudflare API');
    expect(publicRequests().length).toBeGreaterThan(2);
  });
});
