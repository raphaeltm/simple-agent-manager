// The agent API (src/service/agent-api.ts) end to end through the real coordinator and builder
// code, with real RS256 workload identity tokens signed in the test. Only Cloudflare's API,
// GitHub, the token issuer's key document and the containers are stand-ins.
import { afterEach, describe, expect, it, vi } from 'vitest';

import { commit, flat, later, remote, repoName, target, world } from './service-world';

let issuerCount = 0;
const enc = (value: unknown) =>
  Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

async function rsaKey() {
  return (await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify']
  )) as CryptoKeyPair;
}

/** A SAM-like issuer: one signing key published at `${issuer}/.well-known/jwks.json`. */
async function issuerFixture() {
  // A new issuer per test: the service caches keys per issuer for the isolate's lifetime.
  const issuer = `https://sam-${++issuerCount}.example.org/oidc`;
  const key = await rsaKey();
  const jwk = { ...(await crypto.subtle.exportKey('jwk', key.publicKey)), kid: 'k1', use: 'sig' };
  const published: Record<string, unknown>[] = [jwk];
  let keyFetches = 0;
  let down = false;
  const now = () => Math.floor(Date.now() / 1000);
  const claims = (overrides: Record<string, unknown> = {}) => ({
    iss: issuer,
    sub: 'project:P1:user:U1',
    aud: target,
    iat: now(),
    exp: now() + 600,
    jti: crypto.randomUUID(),
    type: 'workload-identity',
    project_id: 'P1',
    user_id: 'U1',
    task_id: 'T1',
    workspace_id: 'W1',
    ...overrides,
  });
  async function sign(
    overrides: Record<string, unknown> = {},
    options: { privateKey?: CryptoKey; header?: Record<string, unknown> } = {}
  ): Promise<string> {
    const header = enc({ alg: 'RS256', kid: 'k1', typ: 'JWT', ...options.header });
    const payload = enc(claims(overrides));
    const signature = await crypto.subtle.sign(
      'RSASSA-PKCS1-v1_5',
      options.privateKey ?? key.privateKey,
      new TextEncoder().encode(header + '.' + payload)
    );
    return header + '.' + payload + '.' + Buffer.from(signature).toString('base64url');
  }
  return {
    issuer,
    sign,
    keyFetches: () => keyFetches,
    /** The issuer's key document answers 503 while down. */
    setDown(value: boolean) {
      down = value;
    },
    /** Publishes another key, as a key rotation does; returns its private key. */
    async rotate(kid: string) {
      const next = await rsaKey();
      published.push({
        ...(await crypto.subtle.exportKey('jwk', next.publicKey)),
        kid,
        use: 'sig',
      });
      return next.privateKey;
    },
    fetch(url: string) {
      if (url !== issuer + '/.well-known/jwks.json') return undefined;
      keyFetches++;
      if (down) return new Response('unavailable', { status: 503 });
      return Response.json({ keys: published });
    },
  };
}

interface Options {
  trust?: Record<string, unknown>;
  /** GitHub's answer when asked whether a commit is on GitHub main (`compare/<sha>...main`). */
  mainComparison?: string;
  /** Commits the internal repo holds besides the deployed one; the last is its main head. */
  commits?: string[];
}

/** An installed SAM (first deploy completed by the owner) with a ready internal repo. */
async function installed(options: Options = {}) {
  const idp = await issuerFixture();
  let mainComparison: (sha: string) => string | number = () => options.mainComparison ?? 'ahead';
  const mainAsked: string[] = [];
  const w = await world({
    fetch: (url) => {
      const issuerAnswer = idp.fetch(url);
      if (issuerAnswer) return issuerAnswer;
      const asked = /\/compare\/([a-f0-9]{40})\.\.\.main\?/.exec(url)?.[1];
      if (!asked) return undefined;
      mainAsked.push(asked);
      const answer = mainComparison(asked);
      return typeof answer === 'number'
        ? new Response('', { status: answer })
        : Response.json({ status: answer });
    },
  });
  w.makeReady([commit, ...(options.commits ?? [later])]);
  await w.page('/sync', { go: '1' });
  w.sync.report({ state: 'completed', result: { before: later, after: later, upToDate: true } });
  await w.sync.builder.alarm();
  expect((await w.request('/deploy', { confirmed: 'yes' })).status).toBe(303);
  w.deploy.report({ state: 'completed' });
  await w.deploy.builder.alarm();
  await w.page();
  // Later container runs keep running until a test reports otherwise.
  w.deploy.report({ state: 'running' });
  w.sync.report({ state: 'running' });
  const writeTokensAtSetup = w.artifacts.state.tokens.filter((t) => t.scope === 'write').length;
  const trust = options.trust ?? { issuer: idp.issuer, allowedSources: [{ projectId: 'P1' }] };
  const saved = await w.request('/agent-trust', { trust: JSON.stringify(trust) });
  expect(saved.status).toBe(303);
  const call = (
    path: string,
    init: { token?: string; body?: unknown; method?: string; ip?: string; cookie?: boolean } = {}
  ) =>
    w.coordinator.fetch(
      new Request(target + '/api/agent/' + path, {
        method: init.method ?? (init.body !== undefined ? 'POST' : 'GET'),
        headers: {
          ...(init.token ? { Authorization: 'Bearer ' + init.token } : {}),
          'CF-Connecting-IP': init.ip ?? '203.0.113.7',
          'Content-Type': 'application/json',
        },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      })
    );
  return {
    ...w,
    idp,
    call,
    setMainComparison(value: string | ((sha: string) => string | number)) {
      mainComparison = typeof value === 'string' ? () => value : value;
    },
    mainAsked,
    /** Write tokens issued since setup (the setup's own sync holds one). */
    newWriteTokens: () =>
      w.artifacts.state.tokens.filter((t) => t.scope === 'write').length - writeTokensAtSetup,
    audit: () => (w.coordinatorMemory.values.get('agentAudit') ?? []) as Record<string, unknown>[],
  };
}

const json = async (response: Response) => (await response.json()) as Record<string, unknown>;

describe('agent API authentication', () => {
  it('does not exist while the owner has not trusted any agent', async () => {
    const w = await world();
    const response = await w.coordinator.fetch(
      new Request(target + '/api/agent/push-token', { method: 'POST' })
    );
    expect(response.status).toBe(404);
    expect(w.coordinatorMemory.values.has('agentAudit')).toBe(false);
  });

  it('accepts a token from a trusted project (control for every refusal below)', async () => {
    const w = await installed();
    const response = await w.call('push-token', { token: await w.idp.sign(), body: {} });
    expect(response.status).toBe(200);
    const body = await json(response);
    expect(body).toMatchObject({ remote, branchPrefix: 'agent/' });
    expect(typeof body.token).toBe('string');
    expect(Date.parse(String(body.expiresAt)) - Date.now()).toBeGreaterThan(1790000);
  });

  it.each([
    [
      'a token signed by another key',
      async (w: Awaited<ReturnType<typeof installed>>) =>
        w.idp.sign({}, { privateKey: (await rsaKey()).privateKey }),
      'signature',
    ],
    [
      'an expired token',
      (w: Awaited<ReturnType<typeof installed>>) =>
        w.idp.sign({
          iat: Math.floor(Date.now() / 1000) - 700,
          exp: Math.floor(Date.now() / 1000) - 100,
        }),
      'expired',
    ],
    [
      'a token for another audience',
      (w: Awaited<ReturnType<typeof installed>>) =>
        w.idp.sign({ aud: 'https://other.example.workers.dev' }),
      'audience',
    ],
    [
      'a token from another issuer',
      (w: Awaited<ReturnType<typeof installed>>) =>
        w.idp.sign({ iss: 'https://evil.example.org/oidc' }),
      'issuer',
    ],
    [
      'a token issued in the future',
      (w: Awaited<ReturnType<typeof installed>>) =>
        w.idp.sign({
          iat: Math.floor(Date.now() / 1000) + 600,
          exp: Math.floor(Date.now() / 1000) + 900,
        }),
      'not_yet_valid',
    ],
    [
      'a token not valid yet',
      (w: Awaited<ReturnType<typeof installed>>) =>
        w.idp.sign({ nbf: Math.floor(Date.now() / 1000) + 300 }),
      'not_yet_valid',
    ],
    [
      'a token living longer than SAM issues',
      (w: Awaited<ReturnType<typeof installed>>) =>
        w.idp.sign({ exp: Math.floor(Date.now() / 1000) + 3600 }),
      'too_old',
    ],
    [
      'an HS256 token',
      (w: Awaited<ReturnType<typeof installed>>) => w.idp.sign({}, { header: { alg: 'HS256' } }),
      'algorithm',
    ],
    [
      'an unsigned token',
      async () => enc({ alg: 'none' }) + '.' + enc({ sub: 'x' }) + '.',
      'malformed',
    ],
    [
      'a token with an unknown key ID',
      (w: Awaited<ReturnType<typeof installed>>) => w.idp.sign({}, { header: { kid: 'k2' } }),
      'unknown_key',
    ],
    [
      'a token that is not a workload identity',
      (w: Awaited<ReturnType<typeof installed>>) => w.idp.sign({ type: 'access' }),
      'claims',
    ],
  ])('refuses %s', async (_name, make, reason) => {
    const w = await installed();
    const token = await make(w);
    const response = await w.call('push-token', { token, body: {} });
    expect(response.status).toBe(401);
    expect(await json(response)).toEqual({ error: 'UNAUTHORIZED', reason });
    expect(w.newWriteTokens()).toBe(0);
    // Unverified callers are counted, never written into the audit log they could flood.
    expect(w.audit()).toHaveLength(0);
    expect(w.coordinatorMemory.values.get('agentUnverified')).toMatchObject({
      count: 1,
      lastReason: reason,
    });
  });

  it('refuses a call without a token, and never accepts the owner session instead', async () => {
    const w = await installed();
    expect((await w.call('push-token', { body: {} })).status).toBe(401);
    // The owner's cookie is no authority for the agent API.
    const cookie = (await w.request('/')).headers.get('Set-Cookie');
    const withCookie = await w.coordinator.fetch(
      new Request(target + '/api/agent/push-token', {
        method: 'POST',
        headers: { Cookie: cookie ?? '' },
      })
    );
    expect(withCookie.status).toBe(401);
  });

  it('refuses a verified token from a project the owner did not trust, counting it', async () => {
    const w = await installed();
    await w.call('push-token', { token: await w.idp.sign(), body: {} });
    const response = await w.call('push-token', {
      token: await w.idp.sign({ project_id: 'P2' }),
      body: {},
    });
    expect(response.status).toBe(403);
    expect(await json(response)).toMatchObject({ error: 'SOURCE_NOT_ALLOWED' });
    expect(w.newWriteTokens()).toBe(1);
    // Any workload of the trusted issuer can mint such a token: it is counted, so it cannot
    // push real entries out of the bounded audit log.
    expect(w.audit()).toHaveLength(1);
    expect(w.audit()[0]).toMatchObject({ projectId: 'P1', result: 'ok' });
    expect(w.coordinatorMemory.values.get('agentUnverified')).toMatchObject({
      count: 1,
      lastReason: 'source_not_allowed',
    });
  });

  it('restricts to listed users when the trust names them', async () => {
    const w = await installed();
    await w.request('/agent-trust', {
      trust: JSON.stringify({
        issuer: w.idp.issuer,
        allowedSources: [{ projectId: 'P1', userId: 'U1' }],
      }),
    });
    expect(
      (await w.call('push-token', { token: await w.idp.sign({ user_id: 'U2' }), body: {} })).status
    ).toBe(403);
    expect((await w.call('push-token', { token: await w.idp.sign(), body: {} })).status).toBe(200);
  });

  it('caches the issuer keys and refetches an unknown key only after a cooldown', async () => {
    const w = await installed();
    await w.call('push-token', { token: await w.idp.sign(), body: {} });
    await w.call('push-token', { token: await w.idp.sign(), body: {} });
    expect(w.idp.keyFetches()).toBe(1);
    await w.call('push-token', {
      token: await w.idp.sign({}, { header: { kid: 'k9' } }),
      body: {},
    });
    await w.call('push-token', {
      token: await w.idp.sign({}, { header: { kid: 'k9' } }),
      body: {},
    });
    expect(w.idp.keyFetches()).toBe(1);
  });
});

describe('the trust setting', () => {
  it('is never writable through the agent API', async () => {
    const w = await installed();
    const token = await w.idp.sign();
    const before = structuredClone(w.coordinatorMemory.values.get('agentTrust'));
    for (const path of ['trust', 'agent-trust', '../agent-trust', 'settings'])
      expect(
        (await w.call(path, { token, body: { issuer: 'https://evil.example.org' } })).status
      ).toBe(404);
    // The owner route refuses a bearer token without the owner session.
    const direct = await w.coordinator.fetch(
      new Request(target + '/agent-trust', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, Origin: target },
        body: new URLSearchParams({ trust: '' }),
      })
    );
    expect(direct.status).toBe(401);
    expect(w.coordinatorMemory.values.get('agentTrust')).toEqual(before);
  });

  it.each([
    [
      'unknown keys',
      {
        issuer: 'https://sam.example.org/oidc',
        allowedSources: [{ projectId: 'P1' }],
        allowedTargets: '*',
      },
    ],
    [
      'an http issuer',
      { issuer: 'http://sam.example.org/oidc', allowedSources: [{ projectId: 'P1' }] },
    ],
    [
      'a private issuer',
      { issuer: 'https://10.0.0.1/oidc', allowedSources: [{ projectId: 'P1' }] },
    ],
    ['no sources', { issuer: 'https://sam.example.org/oidc', allowedSources: [] }],
    [
      'an unknown source key',
      { issuer: 'https://sam.example.org/oidc', allowedSources: [{ project: 'P1' }] },
    ],
  ])('refuses to save a setting with %s and keeps the previous one', async (_name, trust) => {
    const w = await installed();
    const before = structuredClone(w.coordinatorMemory.values.get('agentTrust'));
    const response = await w.request('/agent-trust', { trust: JSON.stringify(trust) });
    expect(response.status).toBe(400);
    expect(flat(await response.text())).toContain('Trust setting not saved');
    expect(w.coordinatorMemory.values.get('agentTrust')).toEqual(before);
    expect((await w.call('push-token', { token: await w.idp.sign(), body: {} })).status).toBe(200);
  });

  it('turns agent access off when the owner clears it, and treats a corrupted value as off', async () => {
    const w = await installed();
    const token = await w.idp.sign();
    expect((await w.request('/agent-trust', { trust: '' })).status).toBe(303);
    expect((await w.call('push-token', { token, body: {} })).status).toBe(404);
    w.coordinatorMemory.values.set('agentTrust', {
      raw: '{"issuer":',
      audience: target,
      savedAt: 1,
    });
    expect((await w.call('push-token', { token, body: {} })).status).toBe(404);
    expect(flat(await w.page())).toContain('Off: the saved setting is not valid.');
  });

  it('keeps its form collapsed, so the page keeps refreshing during a build', async () => {
    const w = await world();
    // Agent access off and on: the client script pauses auto-refresh while an open
    // <details> contains a form (client-script.ts).
    const off = await w.page();
    expect(off).toContain('Agent access');
    expect(off).not.toMatch(/<details[^>]* open[^>]*><summary>Trust setting/);
    expect(off).toContain('<details><summary>Trust setting</summary>');
  });

  it('shows the setting, its audience and recent agent calls on the owner page', async () => {
    const w = await installed();
    await w.call('push-token', { token: await w.idp.sign(), body: {} });
    const html = flat(await w.page());
    expect(html).toContain('Agent access');
    expect(html).toContain(`must name the audience ${target}`);
    expect(html).toMatch(/push-token ok \(200\).{0,40}project P1 · user U1 · task T1/);
  });
});

describe('agent API calls', () => {
  it('push token: a write token for the internal repo only, with a configurable lifetime', async () => {
    const w = await installed();
    w.env.AGENT_PUSH_TOKEN_SECONDS = '600';
    const response = await w.call('push-token', { token: await w.idp.sign(), body: {} });
    const body = await json(response);
    const issued = w.artifacts.state.tokens.at(-1)!;
    expect(issued).toMatchObject({ repo: repoName, scope: 'write', ttl: 600 });
    expect(body.token).toBe(issued.plaintext);
    expect(w.audit()[0]).toMatchObject({ action: 'push-token', result: 'ok', tokenId: issued.id });
  });

  it('deploy: starts a job for a commit in the internal repo, then refuses a second one with its ID', async () => {
    const w = await installed();
    const token = await w.idp.sign();
    const response = await w.call('deploy', { token, body: { commit: later } });
    expect(response.status).toBe(202);
    const { jobId } = await json(response);
    expect(jobId).toMatch(/^[a-f0-9]{32}$/);
    const start = w.deploy.starts.at(-1)!;
    expect(start.env.SAM_SOURCE_COMMIT).toBe(later);
    // The deploy path is the owner's: an update from the last deployed commit, never a takeover.
    expect(w.coordinatorMemory.values.get('installation')).toMatchObject({
      requestedJob: { id: jobId, config: { sourceCommit: later, previousSourceCommit: commit } },
    });
    const again = await w.call('deploy', { token, body: { commit: later } });
    expect(again.status).toBe(409);
    expect(await json(again)).toMatchObject({ error: 'JOB_RUNNING', jobId });
    expect(w.audit()[0]).toMatchObject({
      action: 'deploy',
      reason: 'JOB_RUNNING',
      jobId,
      commit: later,
    });
    expect(w.audit()[1]).toMatchObject({ action: 'deploy', result: 'ok', jobId, commit: later });
  });

  it.each([
    [{ commit: 'b'.repeat(39) }, 400, 'INVALID_COMMIT'],
    [{ commit: later, extra: true }, 400, 'INVALID_COMMIT'],
    [{ commit: 'e'.repeat(40) }, 422, 'COMMIT_NOT_IN_INTERNAL_REPO'],
    [{ commit }, 409, 'ALREADY_DEPLOYED'],
  ])('deploy: refuses %j', async (body, status, error) => {
    const w = await installed();
    const response = await w.call('deploy', { token: await w.idp.sign(), body });
    expect(response.status).toBe(status);
    expect(await json(response)).toMatchObject({ error });
    expect(w.deploy.starts).toHaveLength(1);
  });

  it('deploy: keeps the forward-only source policy', async () => {
    const w = await installed();
    const token = await w.idp.sign();
    // GitHub says the commit is behind the deployed one.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes(`/compare/${commit}...${later}`)
        ? Response.json({ status: 'behind', ahead_by: 0, behind_by: 1 })
        : realFetch(input, init)) as typeof fetch;
    const response = await w.call('deploy', { token, body: { commit: later } });
    expect(response.status).toBe(409);
    expect(await json(response)).toMatchObject({ error: 'SOURCE_NOT_FORWARD' });
    expect(w.deploy.starts).toHaveLength(1);
  });

  it('deploy: refuses while the internal main does not follow GitHub main, shows it, and syncs to repair it', async () => {
    const w = await installed({ mainComparison: 'diverged' });
    const syncsBefore = w.sync.starts.length;
    const response = await w.call('deploy', { token: await w.idp.sign(), body: { commit: later } });
    expect(response.status).toBe(409);
    expect(await json(response)).toMatchObject({ error: 'MAIN_REWRITTEN' });
    expect(w.deploy.starts).toHaveLength(1);
    expect(w.sync.starts.length).toBe(syncsBefore + 1);
    expect(w.sync.starts.at(-1)!.labels).toBeDefined();
    expect(flat(await w.page())).toContain('The internal main was rewritten.');
    // The repair sync finishes: the record clears and the deploy goes through.
    w.sync.report({
      state: 'completed',
      result: { before: 'f'.repeat(40), after: later, repaired: true },
    });
    await w.sync.builder.alarm();
    w.setMainComparison('identical');
    const html = flat(await w.page());
    expect(html).not.toContain('The internal main was rewritten.');
    expect(html).toContain('moved a rewritten main back onto GitHub main');
    expect(
      (await w.call('deploy', { token: await w.idp.sign(), body: { commit: later } })).status
    ).toBe(202);
  });

  it('deploy: never starts a first install or a takeover', async () => {
    const idp = await issuerFixture();
    const w = await world({ fetch: (url) => idp.fetch(url) });
    w.makeReady([commit, later]);
    await w.request('/agent-trust', {
      trust: JSON.stringify({ issuer: idp.issuer, allowedSources: [{ projectId: 'P1' }] }),
    });
    const response = await w.coordinator.fetch(
      new Request(target + '/api/agent/deploy', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + (await idp.sign()) },
        body: JSON.stringify({ commit: later }),
      })
    );
    expect(response.status).toBe(409);
    expect(await json(response)).toMatchObject({ error: 'NOT_INSTALLED' });
    expect(w.deploy.starts).toHaveLength(0);
  });

  it('answers NOT_CONFIGURED to a trusted agent on a service with no installation yet', async () => {
    const idp = await issuerFixture();
    const w = await world({ fetch: (url) => idp.fetch(url) });
    delete w.env.INSTALLATION_CONFIG;
    const saved = await w.request('/agent-trust', {
      trust: JSON.stringify({ issuer: idp.issuer, allowedSources: [{ projectId: 'P1' }] }),
    });
    expect(saved.status).toBe(303);
    const response = await w.coordinator.fetch(
      new Request(target + '/api/agent/push-token', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + (await idp.sign()) },
      })
    );
    expect(response.status).toBe(409);
    expect(await json(response)).toMatchObject({ error: 'NOT_CONFIGURED' });
  });

  it('job status: phase, times, failure and the redacted last log lines', async () => {
    const w = await installed();
    const token = await w.idp.sign();
    const { jobId } = await json(await w.call('deploy', { token, body: { commit: later } }));
    w.deploy.report({
      state: 'running',
      checkpoint: {
        schemaVersion: 1,
        fingerprint: 'x',
        completed: ['preflight'],
        status: 'running',
        activePhase: 'build',
      },
    });
    await w.deploy.builder.alarm();
    const running = await json(await w.call(`jobs/${String(jobId)}`, { token }));
    expect(running).toMatchObject({ jobId, commit: later, status: 'running', finishedAt: null });
    expect(typeof running.startedAt).toBe('string');
    const lines = Array.from({ length: 50 }, (_, i) => `line ${i}`);
    w.deploy.report({ state: 'failed', failure: { step: 'bootstrap', code: 2, tail: lines } });
    await w.deploy.builder.alarm();
    const failed = await json(await w.call(`jobs/${String(jobId)}`, { token }));
    expect(failed).toMatchObject({ status: 'failed', failure: { step: 'bootstrap', code: 2 } });
    expect(typeof failed.finishedAt).toBe('string');
    expect((failed.log as string[]).length).toBeLessThanOrEqual(40);
    expect((await w.call('jobs/' + 'f'.repeat(32), { token })).status).toBe(404);
    expect((await w.call('jobs/not-an-id', { token })).status).toBe(404);
  });

  it('sync: starts the existing sync', async () => {
    const w = await installed();
    const before = w.sync.starts.length;
    const response = await w.call('sync', { token: await w.idp.sign(), body: {} });
    expect(response.status).toBe(202);
    expect(await json(response)).toMatchObject({ sync: { status: 'running' } });
    expect(w.sync.starts.length).toBe(before + 1);
    expect(
      (w.coordinatorMemory.values.get('internalRepo') as { sync: { trigger: string } }).sync.trigger
    ).toBe('agent');
  });
});

describe('rate limits and secrets', () => {
  it('limits calls per verified principal, separately from other principals', async () => {
    const w = await installed();
    await w.request('/agent-trust', {
      trust: JSON.stringify({
        issuer: w.idp.issuer,
        allowedSources: [{ projectId: 'P1' }],
        maxCallsPerHour: 2,
      }),
    });
    const token = await w.idp.sign();
    expect((await w.call('sync', { token, body: {} })).status).not.toBe(429);
    expect((await w.call('sync', { token, body: {} })).status).not.toBe(429);
    const limited = await w.call('sync', { token, body: {} });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
    // Another user in the same trusted project has its own budget.
    expect(
      (await w.call('sync', { token: await w.idp.sign({ user_id: 'U2' }), body: {} })).status
    ).not.toBe(429);
  });

  it('limits attempts per client IP before verifying any token', async () => {
    const w = await installed();
    await w.request('/agent-trust', {
      trust: JSON.stringify({
        issuer: w.idp.issuer,
        allowedSources: [{ projectId: 'P1' }],
        maxAttemptsPerIpPerHour: 2,
      }),
    });
    for (let i = 0; i < 2; i++)
      expect(
        (await w.call('push-token', { token: 'x.y.z', body: {}, ip: '198.51.100.1' })).status
      ).toBe(401);
    expect(
      (await w.call('push-token', { token: await w.idp.sign(), body: {}, ip: '198.51.100.1' }))
        .status
    ).toBe(429);
    expect(
      (await w.call('push-token', { token: await w.idp.sign(), body: {}, ip: '198.51.100.2' }))
        .status
    ).toBe(200);
  });

  it('keeps tokens and secrets out of responses, logs, storage and the audit log', async () => {
    const logged: unknown[] = [];
    const original = { log: console.log, warn: console.warn, error: console.error };
    console.log = console.warn = console.error = (...args: unknown[]) => void logged.push(args);
    try {
      const w = await installed();
      const token = await w.idp.sign();
      const push = await json(await w.call('push-token', { token, body: {} }));
      const { jobId } = await json(await w.call('deploy', { token, body: { commit: later } }));
      const status = await w.call(`jobs/${String(jobId)}`, { token });
      await w.call('push-token', { token: await w.idp.sign({ project_id: 'P2' }), body: {} });
      await w.call('push-token', { token: token.slice(0, -4) + 'AAAA', body: {} });
      const stored = JSON.stringify([...w.coordinatorMemory.values]);
      const everything = stored + JSON.stringify(logged) + (await status.text()) + (await w.page());
      for (const secret of [
        token,
        String(push.token),
        'private-deployment-token',
        'builder-control',
      ])
        expect(everything).not.toContain(secret);
      expect(JSON.stringify(w.audit())).not.toContain(String(push.token));
    } finally {
      Object.assign(console, original);
    }
  });
});

describe('review follow-ups', () => {
  const fork = '9'.repeat(40);
  const shift = (ms: number) => {
    const real = Date.now;
    const base = real();
    vi.spyOn(Date, 'now').mockImplementation(() => base + ms);
  };
  afterEach(() => vi.restoreAllMocks());

  it('deploy: refuses a commit GitHub knows but that is not on GitHub main (a fork), with an on-main control', async () => {
    const w = await installed({ commits: [fork, later] });
    w.setMainComparison((sha) => (sha === fork ? 'diverged' : 'ahead'));
    const token = await w.idp.sign();
    const refusedFork = await w.call('deploy', { token, body: { commit: fork } });
    expect(refusedFork.status).toBe(409);
    expect(await json(refusedFork)).toMatchObject({ error: 'NOT_ON_MAIN' });
    expect(w.mainAsked).toContain(fork);
    expect(w.deploy.starts).toHaveLength(1);
    expect((await w.call('deploy', { token, body: { commit: later } })).status).toBe(202);
  });

  it('deploy: answers 503 when GitHub cannot say whether the internal main follows it', async () => {
    const w = await installed();
    w.setMainComparison(() => 500);
    const response = await w.call('deploy', { token: await w.idp.sign(), body: { commit: later } });
    expect(response.status).toBe(503);
    expect(await json(response)).toMatchObject({ error: 'MAIN_UNVERIFIED' });
    expect(w.deploy.starts).toHaveLength(1);
    expect(w.repo()?.mainRewritten).toBeUndefined();
  });

  it('deploy: two calls at once start one job', async () => {
    const w = await installed();
    const token = await w.idp.sign();
    const answers = await Promise.all([
      w.call('deploy', { token, body: { commit: later } }),
      w.call('deploy', { token, body: { commit: later } }),
    ]);
    expect(answers.map((r) => r.status).sort()).toEqual([202, 409]);
    expect(w.deploy.starts).toHaveLength(2);
  });

  it('push token: refused while the internal repo is not ready', async () => {
    const idp = await issuerFixture();
    const w = await world({ fetch: (url) => idp.fetch(url) });
    await w.request('/agent-trust', {
      trust: JSON.stringify({ issuer: idp.issuer, allowedSources: [{ projectId: 'P1' }] }),
    });
    const response = await w.coordinator.fetch(
      new Request(target + '/api/agent/push-token', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + (await idp.sign()) },
      })
    );
    expect(response.status).toBe(409);
    expect(await json(response)).toMatchObject({ error: 'INTERNAL_REPO_NOT_READY' });
    expect(w.artifacts.state.tokens.filter((t) => t.scope === 'write')).toHaveLength(0);
  });

  it('accepts an audience list that names this service, and refuses one that does not', async () => {
    const w = await installed();
    const ok = await w.call('push-token', {
      token: await w.idp.sign({ aud: ['https://other.example', target] }),
      body: {},
    });
    expect(ok.status).toBe(200);
    const refused = await w.call('push-token', {
      token: await w.idp.sign({ aud: ['https://other.example'] }),
      body: {},
    });
    expect(await json(refused)).toEqual({ error: 'UNAUTHORIZED', reason: 'audience' });
  });

  it('restricts to one agent profile when the trust names it', async () => {
    const w = await installed();
    await w.request('/agent-trust', {
      trust: JSON.stringify({
        issuer: w.idp.issuer,
        allowedSources: [{ projectId: 'P1', agentProfileId: 'A' }],
      }),
    });
    const call = async (claims: Record<string, unknown>) =>
      (await w.call('push-token', { token: await w.idp.sign(claims), body: {} })).status;
    expect(await call({ agent_profile_id: 'B' })).toBe(403);
    expect(await call({})).toBe(403);
    expect(await call({ agent_profile_id: 'A' })).toBe(200);
  });

  it('answers 503 while the issuer’s keys are unavailable, without refetching on every call, then recovers', async () => {
    const w = await installed();
    w.idp.setDown(true);
    const first = await w.call('push-token', { token: await w.idp.sign(), body: {} });
    expect(first.status).toBe(503);
    expect(await json(first)).toMatchObject({ error: 'ISSUER_KEYS_UNAVAILABLE' });
    expect((await w.call('push-token', { token: await w.idp.sign(), body: {} })).status).toBe(503);
    expect(w.idp.keyFetches()).toBe(1);
    expect(w.audit()).toHaveLength(0);
    expect(w.coordinatorMemory.values.has('agentUnverified')).toBe(false);
    w.idp.setDown(false);
    shift(31000);
    expect((await w.call('push-token', { token: await w.idp.sign(), body: {} })).status).toBe(200);
    expect(w.idp.keyFetches()).toBe(2);
  });

  it('accepts a rotated key once the cooldown has passed', async () => {
    const w = await installed();
    expect((await w.call('push-token', { token: await w.idp.sign(), body: {} })).status).toBe(200);
    const privateKey = await w.idp.rotate('k2');
    const rotated = () => w.idp.sign({}, { privateKey, header: { kid: 'k2' } });
    const early = await w.call('push-token', { token: await rotated(), body: {} });
    expect(await json(early)).toEqual({ error: 'UNAUTHORIZED', reason: 'unknown_key' });
    shift(31000);
    expect((await w.call('push-token', { token: await rotated(), body: {} })).status).toBe(200);
    expect(w.idp.keyFetches()).toBe(2);
  });

  it('allows a principal again when its hour has passed', async () => {
    const w = await installed();
    await w.request('/agent-trust', {
      trust: JSON.stringify({
        issuer: w.idp.issuer,
        allowedSources: [{ projectId: 'P1' }],
        maxCallsPerHour: 1,
      }),
    });
    const token = await w.idp.sign();
    expect((await w.call('push-token', { token, body: {} })).status).toBe(200);
    const limited = await w.call('push-token', { token, body: {} });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('Retry-After'))).toBeLessThanOrEqual(3600);
    shift(3601000);
    expect((await w.call('push-token', { token: await w.idp.sign(), body: {} })).status).toBe(200);
  });

  it('keeps the audit log within its configured size, newest first', async () => {
    const w = await installed();
    w.env.AGENT_AUDIT_MAX_ENTRIES = '3';
    for (let i = 0; i < 5; i++)
      await w.call('push-token', { token: await w.idp.sign({ task_id: 'T' + i }), body: {} });
    expect(w.audit().map((entry) => entry.taskId)).toEqual(['T4', 'T3', 'T2']);
  });

  it('keeps the audit log under the storage value limit even with the longest IDs', async () => {
    const w = await installed();
    w.env.AGENT_AUDIT_MAX_ENTRIES = '250';
    const long = (c: string) => c.repeat(256);
    await w.request('/agent-trust', {
      trust: JSON.stringify({ issuer: w.idp.issuer, allowedSources: [{ projectId: long('p') }] }),
    });
    const token = await w.idp.sign({
      project_id: long('p'),
      user_id: long('u'),
      task_id: long('t'),
      workspace_id: long('w'),
    });
    for (let i = 0; i < 120; i++) await w.call('jobs/' + 'f'.repeat(32), { token });
    const stored = JSON.stringify(w.audit());
    expect(new TextEncoder().encode(stored).byteLength).toBeLessThanOrEqual(96 * 1024);
    expect(w.audit().length).toBeGreaterThan(50);
    expect(w.audit()[0]).toMatchObject({ action: 'job-status', taskId: long('t') });
  });

  it('drops audit entries past their retention even when no agent calls again', async () => {
    const w = await installed();
    w.env.AGENT_AUDIT_RETENTION_DAYS = '1';
    await w.call('push-token', { token: await w.idp.sign(), body: {} });
    expect(flat(await w.page())).toMatch(/push-token ok \(200\)/);
    // Age the entry past retention (moving the clock would also end the owner's session).
    const entries = w.audit().map((entry) => ({ ...entry, at: Number(entry.at) - 25 * 3600000 }));
    w.coordinatorMemory.values.set('agentAudit', entries);
    expect(flat(await w.page())).toContain('No agent calls yet.');
    expect(w.audit()).toEqual([]);
  });

  it('keeps rate limiting available for many principals with the longest IDs', async () => {
    const w = await installed();
    const project = 'p'.repeat(256);
    await w.request('/agent-trust', {
      trust: JSON.stringify({ issuer: w.idp.issuer, allowedSources: [{ projectId: project }] }),
    });
    const statuses = new Set<number>();
    for (let i = 0; i < 300; i++) {
      const token = await w.idp.sign({
        project_id: project,
        user_id: String(i).padStart(256, 'u'),
      });
      statuses.add((await w.call('jobs/' + 'f'.repeat(32), { token })).status);
    }
    // Every principal reached the route (unknown job); none was refused by the limiter.
    expect([...statuses]).toEqual([404]);
    const stored = JSON.stringify(w.coordinatorMemory.values.get('agentRateLimits:principal'));
    expect(new TextEncoder().encode(stored).byteLength).toBeLessThan(128 * 1024);
  });

  it('keeps every installation secret out of answers, logs, storage and the page, with liveness checks', async () => {
    const logged: unknown[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args) => void logged.push(args));
    vi.spyOn(console, 'error').mockImplementation((...args) => void logged.push(args));
    vi.spyOn(console, 'log').mockImplementation((...args) => void logged.push(args));
    const w = await installed();
    const token = await w.idp.sign();
    const push = await json(await w.call('push-token', { token, body: {} }));
    const { jobId } = await json(await w.call('deploy', { token, body: { commit: later } }));
    const status = await (await w.call(`jobs/${String(jobId)}`, { token })).text();
    const tampered = await w.call('push-token', { token: token.slice(0, -4) + 'AAAA', body: {} });
    expect(tampered.status).toBe(401);
    await w.call('push-token', { token: await w.idp.sign({ project_id: 'P2' }), body: {} });
    const page = await w.page();
    const everything =
      JSON.stringify([...w.coordinatorMemory.values]) + JSON.stringify(logged) + status + page;
    expect(everything).toContain(String(jobId));
    expect(logged.length).toBeGreaterThan(0);
    expect(page).toContain('Recent agent calls');
    for (const secret of [
      token,
      String(push.token),
      'private-deployment-token',
      'private-runtime-token',
      'private-r2-secret',
      'private-passphrase',
      'builder-control',
    ])
      expect(everything).not.toContain(secret);
  });
});
