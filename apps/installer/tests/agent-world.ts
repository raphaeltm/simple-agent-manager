// Shared world for the agent API suites: an installed SAM with a ready internal repo, a SAM-like
// token issuer signing real RS256 workload identity tokens, and an agent call helper.
import { expect } from 'vitest';

import { commit, later, target, world } from './service-world';

let issuerCount = 0;
export const enc = (value: unknown) =>
  Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

export async function rsaKey() {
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
export async function issuerFixture() {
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

export interface Options {
  trust?: Record<string, unknown>;
  /** GitHub's answer when asked whether a commit is on GitHub main (`compare/<sha>...main`). */
  mainComparison?: string;
  /** Commits the internal repo holds besides the deployed one; the last is its main head. */
  commits?: string[];
  /**
   * The internal repo's whole history, oldest first, the deployed commit included; replaces
   * `commits`. The fake reads insertion order as the order of commits (internal-repo-fixture.ts).
   */
  history?: string[];
}

/** An installed SAM (first deploy completed by the owner) with a ready internal repo. */
export async function installed(options: Options = {}) {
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
  w.makeReady(options.history ?? [commit, ...(options.commits ?? [later])]);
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

export const json = async (response: Response) =>
  (await response.json()) as Record<string, unknown>;
