import { describe, expect, it } from 'vitest';

import {
  DEFAULT_DEPLOY_HEALTH_ATTEMPTS,
  DEFAULT_DEPLOY_HEALTH_REQUEST_TIMEOUT_MS,
  DEFAULT_DEPLOY_VERIFY_POLL_INTERVAL_MS,
  DEFAULT_DEPLOY_VERIFY_TIMEOUT_MS,
  readDeployCheckSettings,
  readDeployCheckTarget,
  verifyProductionDeploy,
} from './verify-production-deploy';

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

describe('verifyProductionDeploy', () => {
  it('passes when the newest deployment is this commit at 100% and the API is healthy', async () => {
    const h = harness([deployments()], [healthy()]);
    await expect(verifyProductionDeploy(h.options)).resolves.toBe('healthy');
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
    await expect(verifyProductionDeploy(h.options)).rejects.toThrow(
      `Newest Worker deployment is "commit:${OTHER}", expected "commit:${COMMIT}"`
    );
    expect(h.count(HEALTH_URL)).toBe(0);
  });

  it('fails on an unlabelled newest deployment, such as a later secret change', async () => {
    const h = harness([deployments(null)], [healthy()]);
    await expect(verifyProductionDeploy(h.options)).rejects.toThrow(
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
    await expect(verifyProductionDeploy(h.options)).rejects.toThrow(
      'Expected one active Worker version at 100%'
    );
  });

  it('fails when the Worker has no deployments or the result is unreadable', async () => {
    const none = harness([json({ success: true, result: { deployments: [] } })], [healthy()]);
    await expect(verifyProductionDeploy(none.options)).rejects.toThrow('Worker has no deployments');
    const failed = harness([json({ success: false, errors: [{ message: 'x' }] })], [healthy()]);
    await expect(verifyProductionDeploy(failed.options)).rejects.toThrow(
      'Unreadable Cloudflare API result'
    );
    const html = harness([new Response('<html>', { status: 200 })], [healthy()]);
    await expect(verifyProductionDeploy(html.options)).rejects.toThrow(
      'Unreadable Cloudflare API response'
    );
  });

  it('retries a transient Cloudflare API error and then passes', async () => {
    const h = harness(
      [json({}, 500), new Error('socket hang up'), json({}, 429), deployments()],
      [healthy()]
    );
    await expect(verifyProductionDeploy(h.options)).resolves.toBe('healthy');
    expect(h.count(DEPLOYMENTS_URL)).toBe(4);
    expect(h.lines).toContain('Cloudflare API HTTP 500; retrying');
    expect(h.lines).toContain('Cloudflare API request failed; retrying');
    expect(h.lines).toContain('Cloudflare API HTTP 429; retrying');
  });

  it('fails at the deadline when the Cloudflare API stays unreadable', async () => {
    const h = harness([json({}, 503)], [healthy()]);
    await expect(verifyProductionDeploy(h.options)).rejects.toThrow(
      'Deployment identity could not be read within 100ms (Cloudflare API HTTP 503)'
    );
    // Bounded: it never sleeps past the deadline, and never reaches the health probe.
    expect(h.elapsed()).toBeLessThanOrEqual(100);
    expect(h.count(DEPLOYMENTS_URL)).toBe(11);
    expect(h.count(HEALTH_URL)).toBe(0);
  });

  it('fails at once on a permission error instead of retrying', async () => {
    const h = harness([json({ success: false }, 403)], [healthy()]);
    await expect(verifyProductionDeploy(h.options)).rejects.toThrow('Cloudflare API HTTP 403');
    expect(h.count(DEPLOYMENTS_URL)).toBe(1);
  });

  it('fails when SAM answers degraded, even with a healthy answer queued behind it', async () => {
    const h = harness([deployments()], [json({ status: 'degraded' }, 503), healthy()]);
    await expect(verifyProductionDeploy(h.options)).rejects.toThrow('API reports degraded status');
    expect(h.count(HEALTH_URL)).toBe(1);
  });

  it('passes with a notice when Cloudflare blocks the runner on every attempt', async () => {
    const h = harness([deployments()], [blocked()]);
    await expect(verifyProductionDeploy(h.options)).resolves.toBe('unreachable');
    expect(h.count(HEALTH_URL)).toBe(3);
    expect(h.lines).toContain('/health attempt 3/3: HTTP 403 cf-mitigated=challenge');
    const notice = h.lines.find((line) => line.startsWith('::notice '));
    expect(notice).toContain('last: HTTP 403');
    expect(notice).toContain('confirmed through the Cloudflare API');
  });

  it('passes with a notice when the runner gets no response at all', async () => {
    const h = harness([deployments()], [new Error('timeout')]);
    await expect(verifyProductionDeploy(h.options)).resolves.toBe('unreachable');
    expect(h.lines.find((line) => line.startsWith('::notice '))).toContain('last: no response');
  });

  it('reports healthy when a later attempt gets through', async () => {
    const h = harness([deployments()], [blocked(), healthy()]);
    await expect(verifyProductionDeploy(h.options)).resolves.toBe('healthy');
    expect(h.count(HEALTH_URL)).toBe(2);
    expect(h.lines.some((line) => line.startsWith('::notice '))).toBe(false);
  });

  it('fails when every attempt reaches SAM and gets a server error', async () => {
    const h = harness([deployments()], [new Response('error code: 1101', { status: 500 })]);
    await expect(verifyProductionDeploy(h.options)).rejects.toThrow(
      'API answered /health with a server error on every attempt (last HTTP 500)'
    );
    expect(h.count(HEALTH_URL)).toBe(3);
  });

  it('does not fail on server errors mixed with a block', async () => {
    const h = harness(
      [deployments()],
      [new Response('', { status: 502 }), blocked(), new Response('', { status: 502 })]
    );
    await expect(verifyProductionDeploy(h.options)).resolves.toBe('unreachable');
  });

  it('does not treat a 200 without a SAM health body as healthy', async () => {
    const h = harness([deployments()], [new Response('<html>interstitial</html>')]);
    await expect(verifyProductionDeploy(h.options)).resolves.toBe('unreachable');
    expect(h.count(HEALTH_URL)).toBe(3);
  });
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
    for (const value of ['0', '-1', '1.5', 'abc'])
      expect(() => readDeployCheckSettings({ DEPLOY_HEALTH_ATTEMPTS: value })).toThrow(
        'DEPLOY_HEALTH_ATTEMPTS must be a positive integer'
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
