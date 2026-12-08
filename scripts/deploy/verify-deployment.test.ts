import { spawnSync } from 'node:child_process';

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_DEPLOY_HEALTH_ATTEMPTS,
  DEFAULT_DEPLOY_HEALTH_REQUEST_TIMEOUT_MS,
  DEFAULT_DEPLOY_VERIFY_POLL_INTERVAL_MS,
  DEFAULT_DEPLOY_VERIFY_TIMEOUT_MS,
  readDeployCheckSettings,
  readDeployCheckTarget,
  verifyDeployment,
} from './verify-deployment';

const COMMIT = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const DEPLOYMENTS_URL =
  'https://api.cloudflare.com/client/v4/accounts/acct/workers/scripts/sam-api-prod/deployments';
const HEALTH_URL = 'https://api.example.com/health';

type Reply = Response | Error;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const deployments = (
  message: string | null = `commit:${COMMIT}`,
  versions: unknown = [{ version_id: 'v1', percentage: 100 }]
) =>
  json({
    success: true,
    result: {
      deployments: [
        { versions, annotations: message ? { 'workers/message': message } : {} },
        // An older deployment of another commit must never be the one that is read.
        {
          versions: [{ version_id: 'v0', percentage: 100 }],
          annotations: { 'workers/message': `commit:${OTHER}` },
        },
      ],
    },
  });
const healthy = () => json({ status: 'healthy', timestamp: 't' });
const blocked = () =>
  new Response('<html>Just a moment...</html>', {
    status: 403,
    headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' },
  });

/** Each URL answers from its own queue; the last reply repeats. */
function harness(api: Reply[], health: Reply[]) {
  let time = 0;
  const lines: string[] = [];
  const calls: { url: string; init?: RequestInit }[] = [];
  const queues: Record<string, Reply[]> = {
    [DEPLOYMENTS_URL]: [...api],
    [HEALTH_URL]: [...health],
  };
  const options = {
    account: 'acct',
    token: 'secret-token',
    worker: 'sam-api-prod',
    commit: COMMIT,
    apiUrl: 'https://api.example.com',
    settings: { timeoutMs: 100, pollIntervalMs: 10, healthAttempts: 3, requestTimeoutMs: 50 },
    now: () => time,
    sleep: async (ms: number) => {
      time += ms;
    },
    log: (line: string) => lines.push(line),
    fetcher: async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      const queue = queues[url];
      if (!queue?.length) throw new Error(`Unexpected request ${url}`);
      const reply = queue.length > 1 ? queue.shift() : queue[0];
      if (reply instanceof Error) throw reply;
      return (reply as Response).clone();
    },
  };
  const count = (url: string) => calls.filter((call) => call.url === url).length;
  return { options, lines, calls, count, elapsed: () => time };
}

describe('verifyDeployment', () => {
  it('passes when the newest deployment is this commit at 100% and the API is healthy', async () => {
    const h = harness([deployments()], [healthy()]);
    await expect(verifyDeployment(h.options)).resolves.toBe('healthy');
    expect(h.count(DEPLOYMENTS_URL)).toBe(1);
    expect(h.count(HEALTH_URL)).toBe(1);
    expect(h.lines.join('\n')).toContain(`serving commit:${COMMIT} at 100%`);
    expect(h.lines.join('\n')).toContain('/health attempt 1/3: HTTP 200 status=healthy');
    // The token goes to Cloudflare's API only, never to the installation's own origin.
    expect(new Headers(h.calls[0].init?.headers).get('authorization')).toBe('Bearer secret-token');
    expect(h.calls[1].init?.headers).toBeUndefined();
    expect(h.lines.join('\n')).not.toContain('secret-token');
  });

  it('fails when the newest deployment is another commit, without asking for health', async () => {
    const h = harness([deployments(`commit:${OTHER}`)], [healthy()]);
    await expect(verifyDeployment(h.options)).rejects.toThrow(
      `Newest Worker deployment is "commit:${OTHER}", expected "commit:${COMMIT}"`
    );
    expect(h.count(HEALTH_URL)).toBe(0);
  });

  it('fails on an unlabelled newest deployment, such as a later secret change', async () => {
    const h = harness([deployments(null)], [healthy()]);
    await expect(verifyDeployment(h.options)).rejects.toThrow(
      'Newest Worker deployment is unlabelled'
    );
  });

  it.each([
    [
      'split traffic',
      [
        { version_id: 'v1', percentage: 50 },
        { version_id: 'v0', percentage: 50 },
      ],
    ],
    ['a partial rollout', [{ version_id: 'v1', percentage: 10 }]],
    ['no versions', []],
  ])('fails on %s', async (_name, versions) => {
    const h = harness([deployments(`commit:${COMMIT}`, versions)], [healthy()]);
    await expect(verifyDeployment(h.options)).rejects.toThrow(
      'Expected one active Worker version at 100%'
    );
  });

  it('fails when the Worker has no deployments or the result is unreadable', async () => {
    const none = harness([json({ success: true, result: { deployments: [] } })], [healthy()]);
    await expect(verifyDeployment(none.options)).rejects.toThrow('Worker has no deployments');
    const failed = harness([json({ success: false, errors: [{ message: 'x' }] })], [healthy()]);
    await expect(verifyDeployment(failed.options)).rejects.toThrow(
      'Unreadable Cloudflare API result'
    );
    const html = harness([new Response('<html>', { status: 200 })], [healthy()]);
    await expect(verifyDeployment(html.options)).rejects.toThrow(
      'Unreadable Cloudflare API response'
    );
  });

  it('retries a transient Cloudflare API error and then passes', async () => {
    const h = harness(
      [json({}, 500), new Error('socket hang up'), json({}, 429), deployments()],
      [healthy()]
    );
    await expect(verifyDeployment(h.options)).resolves.toBe('healthy');
    expect(h.count(DEPLOYMENTS_URL)).toBe(4);
    expect(h.lines).toContain('Cloudflare API HTTP 500; retrying');
    expect(h.lines).toContain('Cloudflare API request failed; retrying');
    expect(h.lines).toContain('Cloudflare API HTTP 429; retrying');
  });

  it('fails at the deadline when the Cloudflare API stays unreadable', async () => {
    const h = harness([json({}, 503)], [healthy()]);
    await expect(verifyDeployment(h.options)).rejects.toThrow(
      'Deployment identity could not be read within 100ms (Cloudflare API HTTP 503)'
    );
    // Bounded: it never sleeps past the deadline, and never reaches the health probe.
    expect(h.elapsed()).toBeLessThanOrEqual(100);
    expect(h.count(DEPLOYMENTS_URL)).toBe(11);
    expect(h.count(HEALTH_URL)).toBe(0);
  });

  it('fails at once on a permission error instead of retrying', async () => {
    const h = harness([json({ success: false }, 403)], [healthy()]);
    await expect(verifyDeployment(h.options)).rejects.toThrow('Cloudflare API HTTP 403');
    expect(h.count(DEPLOYMENTS_URL)).toBe(1);
  });

  it('fails when SAM answers degraded, even with a healthy answer queued behind it', async () => {
    const h = harness([deployments()], [json({ status: 'degraded' }, 503), healthy()]);
    await expect(verifyDeployment(h.options)).rejects.toThrow('API reports degraded status');
    expect(h.count(HEALTH_URL)).toBe(1);
  });

  it('passes with a notice when Cloudflare blocks the runner on every attempt', async () => {
    const h = harness([deployments()], [blocked()]);
    await expect(verifyDeployment(h.options)).resolves.toBe('unreachable');
    expect(h.count(HEALTH_URL)).toBe(3);
    expect(h.lines).toContain('/health attempt 3/3: HTTP 403 cf-mitigated="challenge"');
    const notice = h.lines.find((line) => line.startsWith('::notice '));
    expect(notice).toContain('last: HTTP 403');
    expect(notice).toContain('confirmed through the Cloudflare API');
  });

  it('passes with a notice when the runner gets no response at all', async () => {
    const h = harness([deployments()], [new Error('timeout')]);
    await expect(verifyDeployment(h.options)).resolves.toBe('unreachable');
    expect(h.lines.find((line) => line.startsWith('::notice '))).toContain('last: no response');
  });

  it('reports healthy when a later attempt gets through', async () => {
    const h = harness([deployments()], [blocked(), healthy()]);
    await expect(verifyDeployment(h.options)).resolves.toBe('healthy');
    expect(h.count(HEALTH_URL)).toBe(2);
    expect(h.lines.some((line) => line.startsWith('::notice '))).toBe(false);
  });

  it('fails when every attempt reaches SAM and gets a server error', async () => {
    const h = harness([deployments()], [new Response('error code: 1101', { status: 500 })]);
    await expect(verifyDeployment(h.options)).rejects.toThrow(
      'API answered /health only with server errors (last HTTP 500)'
    );
    expect(h.count(HEALTH_URL)).toBe(3);
  });

  it('fails on server errors even when another attempt got no response', async () => {
    const h = harness(
      [deployments()],
      [new Response('', { status: 500 }), new Error('timeout'), new Response('', { status: 502 })]
    );
    await expect(verifyDeployment(h.options)).rejects.toThrow(
      'only with server errors (last HTTP 502)'
    );
  });

  it('does not fail on server errors mixed with a block', async () => {
    const h = harness(
      [deployments()],
      [new Response('', { status: 502 }), blocked(), new Response('', { status: 502 })]
    );
    await expect(verifyDeployment(h.options)).resolves.toBe('unreachable');
  });

  it('does not treat a 200 without a SAM health body as healthy', async () => {
    const h = harness([deployments()], [new Response('<html>interstitial</html>')]);
    await expect(verifyDeployment(h.options)).resolves.toBe('unreachable');
    expect(h.count(HEALTH_URL)).toBe(3);
  });
});

describe('verifyDeployment request handling', () => {
  it('bounds every request, never follows a redirect with the token, and reads health unauthenticated', async () => {
    const h = harness([deployments()], [healthy()]);
    await verifyDeployment(h.options);
    for (const call of h.calls) expect(call.init?.signal).toBeInstanceOf(AbortSignal);
    expect(h.calls[0].init?.redirect).toBe('error');
    expect(h.calls[1].init?.redirect).toBe('manual');
  });

  it('cuts off a hanging health request and counts it as no response', async () => {
    const h = harness([deployments()], [healthy()]);
    const inner = h.options.fetcher;
    h.options.fetcher = (url, init) =>
      url === HEALTH_URL
        ? new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          })
        : inner(url, init);
    h.options.settings = { ...h.options.settings, requestTimeoutMs: 20, healthAttempts: 2 };
    await expect(verifyDeployment(h.options)).resolves.toBe('unreachable');
    expect(h.lines).toContain('/health attempt 2/2: no response');
  });

  it('pauses between health attempts but not after the last', async () => {
    const h = harness([deployments()], [blocked()]);
    await verifyDeployment(h.options);
    expect(h.elapsed()).toBe(20);
    const one = harness([deployments()], [blocked()]);
    one.options.settings = { ...one.options.settings, healthAttempts: 1 };
    await verifyDeployment(one.options);
    expect(one.count(HEALTH_URL)).toBe(1);
    expect(one.elapsed()).toBe(0);
  });

  it('needs a 2xx for healthy and treats a redirect as no health answer', async () => {
    const forbidden = harness([deployments()], [json({ status: 'healthy' }, 403)]);
    await expect(verifyDeployment(forbidden.options)).resolves.toBe('unreachable');
    const redirected = harness(
      [deployments()],
      [new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } })]
    );
    await expect(verifyDeployment(redirected.options)).resolves.toBe('unreachable');
    expect(redirected.count(HEALTH_URL)).toBe(3);
  });

  it('fails closed on a string percentage and on a null newest deployment', async () => {
    const text = harness(
      [deployments(`commit:${COMMIT}`, [{ version_id: 'v1', percentage: '100' }])],
      [healthy()]
    );
    await expect(verifyDeployment(text.options)).rejects.toThrow(
      'Expected one active Worker version at 100%'
    );
    const empty = harness([json({ success: true, result: { deployments: [null] } })], [healthy()]);
    await expect(verifyDeployment(empty.options)).rejects.toThrow('Worker has no deployments');
  });

  it('never prints a response value that could start a workflow command', async () => {
    // A deployment message, a health word and a header are all written by someone else.
    const message = harness(
      [deployments('x\n::add-mask::oops\r\n::stop-commands::t')],
      [healthy()]
    );
    const error = await verifyDeployment(message.options).catch((e: Error) => e.message);
    expect(error).toContain('Newest Worker deployment is "x?::add-mask::oops??::stop-commands::t"');
    expect(error).not.toMatch(/[\r\n]/);

    const health = harness(
      [deployments()],
      [
        new Response(JSON.stringify({ status: 'up\n::error::forged' }), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'cf-mitigated': `::warning::${'b'.repeat(200)}`,
          },
        }),
      ]
    );
    await expect(verifyDeployment(health.options)).resolves.toBe('unreachable');
    // Lines the script starts with `::` on purpose are its own notice; no other line may.
    for (const line of health.lines) {
      expect(line).not.toMatch(/[\r\n]/);
      if (line.startsWith('::')) expect(line.startsWith('::notice title=Public health')).toBe(true);
    }
    expect(health.lines.join(' ')).not.toContain('forged');
    // A header cannot carry a line break; it is still bounded and quoted, never line-initial.
    expect(health.lines).toContain(
      `/health attempt 1/3: HTTP 200 cf-mitigated="::warning::${'b'.repeat(109)}"`
    );
  });

  it('does not read a non-JSON body, however large', async () => {
    let read = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          read = true;
          controller.enqueue(new Uint8Array(1024));
        },
      },
      // Nothing is produced until someone reads.
      { highWaterMark: 0 }
    );
    const h = harness([deployments()], [healthy()]);
    const inner = h.options.fetcher;
    h.options.fetcher = async (url, init) =>
      url === HEALTH_URL
        ? new Response(body, { status: 403, headers: { 'content-type': 'text/html' } })
        : inner(url, init);
    h.options.settings = { ...h.options.settings, healthAttempts: 1 };
    await expect(verifyDeployment(h.options)).resolves.toBe('unreachable');
    expect(read).toBe(false);
  });
});

describe('verify-deployment CLI', () => {
  // The step runs this file directly: if the entry guard stopped matching, the step would
  // exit 0 having checked nothing.
  it('runs when executed and exits 1 with an ::error:: line on a bad environment', () => {
    const result = spawnSync('pnpm', ['exec', 'tsx', 'scripts/deploy/verify-deployment.ts'], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      encoding: 'utf8',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('::error::Cloudflare account and token required');
  }, 60_000);
});

describe('deploy check configuration', () => {
  it('uses the defaults when nothing is set, as production does', () => {
    expect(readDeployCheckSettings({})).toEqual({
      timeoutMs: DEFAULT_DEPLOY_VERIFY_TIMEOUT_MS,
      pollIntervalMs: DEFAULT_DEPLOY_VERIFY_POLL_INTERVAL_MS,
      healthAttempts: DEFAULT_DEPLOY_HEALTH_ATTEMPTS,
      requestTimeoutMs: DEFAULT_DEPLOY_HEALTH_REQUEST_TIMEOUT_MS,
    });
    // An unset GitHub Environment variable arrives as an empty string.
    expect(readDeployCheckSettings({ DEPLOY_HEALTH_ATTEMPTS: '' }).healthAttempts).toBe(
      DEFAULT_DEPLOY_HEALTH_ATTEMPTS
    );
  });

  it('reads overrides and rejects values that are not positive integers', () => {
    expect(
      readDeployCheckSettings({
        DEPLOY_VERIFY_TIMEOUT_MS: '60000',
        DEPLOY_VERIFY_POLL_INTERVAL_MS: '1000',
        DEPLOY_HEALTH_ATTEMPTS: '1',
        DEPLOY_HEALTH_REQUEST_TIMEOUT_MS: '2000',
      })
    ).toEqual({
      timeoutMs: 60000,
      pollIntervalMs: 1000,
      healthAttempts: 1,
      requestTimeoutMs: 2000,
    });
    for (const value of ['0', '-1', '1.5', 'abc', '11'])
      expect(() => readDeployCheckSettings({ DEPLOY_HEALTH_ATTEMPTS: value })).toThrow(
        'DEPLOY_HEALTH_ATTEMPTS must be a positive integer of at most 10'
      );
    // A mistyped deadline must not hold the job until its own timeout.
    expect(() => readDeployCheckSettings({ DEPLOY_VERIFY_TIMEOUT_MS: '6000000' })).toThrow(
      'at most 600000'
    );
    expect(() => readDeployCheckSettings({ DEPLOY_VERIFY_POLL_INTERVAL_MS: '60001' })).toThrow(
      'at most 60000'
    );
    expect(() => readDeployCheckSettings({ DEPLOY_HEALTH_REQUEST_TIMEOUT_MS: '100001' })).toThrow(
      'DEPLOY_HEALTH_REQUEST_TIMEOUT_MS must be an integer from 1000 to 100000'
    );
  });

  it('accepts the request deadline range the staging Health Check step accepts, and no wider', () => {
    // deploy-reusable.yml's Health Check reads the same variable and rejects values below 1000;
    // a value one step accepts and the other rejects would fail only staging deploys.
    for (const value of ['1000', '100000'])
      expect(
        readDeployCheckSettings({ DEPLOY_HEALTH_REQUEST_TIMEOUT_MS: value }).requestTimeoutMs
      ).toBe(Number(value));
    for (const value of ['1', '999', '0', '1e4', '01000', '1000.0', '0x3E8', ' 2000'])
      expect(() => readDeployCheckSettings({ DEPLOY_HEALTH_REQUEST_TIMEOUT_MS: value })).toThrow(
        'DEPLOY_HEALTH_REQUEST_TIMEOUT_MS must be an integer from 1000 to 100000'
      );
  });

  it('requires a full commit SHA, a Worker name and an https API URL', () => {
    const env = {
      CLOUDFLARE_ACCOUNT_ID: 'acct',
      CLOUDFLARE_API_TOKEN: 'secret-token',
      API_WORKER_NAME: 'sam-api-prod',
      DEPLOY_COMMIT_SHA: COMMIT,
      API_URL: 'https://api.example.com/',
    };
    expect(readDeployCheckTarget(env)).toEqual({
      account: 'acct',
      token: 'secret-token',
      worker: 'sam-api-prod',
      commit: COMMIT,
      apiUrl: 'https://api.example.com',
    });
    expect(() => readDeployCheckTarget({ ...env, DEPLOY_COMMIT_SHA: 'abc1234' })).toThrow(
      'full commit SHA'
    );
    expect(() => readDeployCheckTarget({ ...env, API_URL: 'http://api.example.com' })).toThrow(
      'https URL'
    );
    expect(() => readDeployCheckTarget({ ...env, API_URL: '' })).toThrow('https URL');
    expect(() => readDeployCheckTarget({ ...env, API_WORKER_NAME: '' })).toThrow(
      'API_WORKER_NAME required'
    );
    expect(() => readDeployCheckTarget({ ...env, CLOUDFLARE_API_TOKEN: '' })).toThrow(
      'account and token required'
    );
  });
});
