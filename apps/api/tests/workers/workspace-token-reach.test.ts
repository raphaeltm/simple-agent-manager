/**
 * What a workspace token can reach, through the REAL Worker entry on workerd + D1:
 *
 * 1. Request logs: a model-proxy request carries the workspace callback token as a path
 *    segment. Every line the logger writes for that request is read back, and none may hold
 *    the token, while the `http.request` line itself is still written.
 * 2. Browser traffic to a VM agent (`ws-{id}.*`): the node must get a token without the
 *    browser's control-plane session claim, delivered the way deployed agents read it (the
 *    `?token=` query), and none of the browser's control-plane cookies. The agent's own
 *    `vm_session_*` cookie still reaches it.
 *
 * Token values are never printed: assertions compare them, or read claim names only.
 */
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { createLocalJWKSet, decodeJwt, decodeProtectedHeader, jwtVerify } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../src/env';
import worker from '../../src/index';
import {
  signCallbackToken,
  signPortAccessToken,
  signWorkspaceConnectionToken,
} from '../../src/services/jwt';
import { verifyWorkspaceConnectionToken } from '../../src/services/jwt-verify';
import { buildNodeCloudInit } from '../../src/services/node-provisioning-cloud-init';
import { seedNode, seedSignedInUser, seedUser, seedWorkspace } from './helpers/seed-d1';

const testEnv = (): Env => ({ ...env }) as Env;

async function call(request: Request): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, testEnv(), ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

function suffix(): string {
  return crypto.randomUUID().replaceAll('-', '').slice(0, 16).toUpperCase();
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** A random ULID-shaped id, which workspace subdomains require. */
function ulid(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(26)), (b) => CROCKFORD[b % 32]).join('');
}

/** A signed-in browser session: its cookie header and the raw session token behind it. */
async function signedInSession(userId: string): Promise<{ cookie: string; sessionToken: string }> {
  const cookie = await seedSignedInUser(userId);
  const value = cookie.slice(cookie.indexOf('=') + 1);
  return { cookie, sessionToken: value.slice(0, value.lastIndexOf('.')) };
}

describe('request logs never hold a token carried in the path', () => {
  let lines: string[];
  beforeEach(() => {
    lines = [];
    const capture = (...args: unknown[]) => {
      lines.push(
        args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ')
      );
    };
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation(capture);
    }
  });
  afterEach(() => vi.restoreAllMocks());

  it('writes the model-proxy request line with the token segment redacted', async () => {
    const workspaceId = `WSLOG${suffix()}`;
    const token = await signCallbackToken(workspaceId, testEnv(), { callbackGeneration: null });

    const response = await call(
      new Request(`https://api.${env.BASE_DOMAIN}/ai/proxy/${token}/anthropic/v1/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'claude-sonnet-5', messages: [] }),
      })
    );
    // The workspace does not exist, so the proxy refuses it; the request is still logged.
    expect(response.status).toBeGreaterThanOrEqual(400);

    const requestLines = lines
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((entry) => entry?.event === 'http.request');
    expect(requestLines).toHaveLength(1);
    expect(requestLines[0]?.path).toBe('/ai/proxy/[REDACTED]/anthropic/v1/messages');
    // Nothing the logger received for this request carries the token, or any part of it.
    const signature = token.slice(token.lastIndexOf('.') + 1);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.some((line) => line.includes(token))).toBe(false);
    expect(lines.some((line) => line.includes(signature))).toBe(false);
  });

  // These path values are not JWT-shaped, so only the path redaction can keep them out.
  it.each([
    ['/api/bootstrap/', ''],
    ['/api/projects/invite-links/', '/request'],
  ])('redacts the value after %s on the request line', async (prefix, tail) => {
    const value = `fixture-${crypto.randomUUID()}`;

    await call(
      new Request(`https://api.${env.BASE_DOMAIN}${prefix}${value}${tail}`, { method: 'POST' })
    );

    const requestLines = lines.filter((line) => line.includes('"http.request"'));
    expect(requestLines).toHaveLength(1);
    expect(JSON.parse(requestLines[0] ?? '{}').path).toBe(`${prefix}[REDACTED]${tail}`);
    expect(lines.some((line) => line.includes(value))).toBe(false);
  });

  it('still logs ordinary request paths unchanged', async () => {
    await call(new Request(`https://api.${env.BASE_DOMAIN}/api/this-route-does-not-exist`));
    const entry = lines
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find((parsed) => parsed?.event === 'http.request');
    expect(entry?.path).toBe('/api/this-route-does-not-exist');
  });
});

describe('browser requests a VM agent receives', () => {
  let upstream: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    upstream = vi.fn(async () => new Response('agent ok', { status: 200 }));
    vi.stubGlobal('fetch', upstream);
  });
  afterEach(() => vi.unstubAllGlobals());

  async function seedVmWorkspace(userId: string): Promise<{ workspaceId: string; host: string }> {
    const nodeId = `NDTOK${suffix()}`;
    const workspaceId = ulid();
    await seedUser(userId);
    await seedNode(nodeId, userId, { status: 'running' });
    await env.DATABASE.prepare(`UPDATE nodes SET runtime = 'vm' WHERE id = ?`).bind(nodeId).run();
    await seedWorkspace(workspaceId, nodeId, userId, { status: 'running' });
    return { workspaceId, host: `ws-${workspaceId.toLowerCase()}.${env.BASE_DOMAIN}` };
  }

  function forwarded(): { url: URL; headers: Headers } {
    expect(upstream).toHaveBeenCalledOnce();
    const [input, init] = upstream.mock.calls[0] as [string, RequestInit];
    return { url: new URL(input), headers: new Headers(init.headers) };
  }

  it('forwards a re-signed token without the session claim, and no control-plane cookie', async () => {
    const userId = `tok-user-${suffix().toLowerCase()}`;
    const { workspaceId, host } = await seedVmWorkspace(userId);
    const { sessionToken } = await signedInSession(userId);
    const notAfter = new Date(Date.now() + 20 * 60_000);
    const { token } = await signWorkspaceConnectionToken(userId, workspaceId, testEnv(), {
      sessionToken,
      notAfter,
    });
    const browserClaims = decodeJwt(token);
    expect(Object.keys(browserClaims)).toContain('sessionToken');

    const response = await call(
      new Request(`https://${host}/agent/ws?token=${token}&sessionId=chat-1`, {
        headers: {
          Cookie: [
            '__Secure-better-auth.session_token=control-plane-value',
            'better-auth.dont_remember=1',
            'sam_port_access=port-value',
            `vm_session_${workspaceId}=agent-value`,
            'theme=dark',
          ].join('; '),
          Authorization: `Bearer ${token}`,
        },
      })
    );
    expect(response.status).toBe(200);

    const { url, headers } = forwarded();
    expect(url.hostname.endsWith(`.vm.${env.BASE_DOMAIN}`)).toBe(true);
    // Other query parameters survive; the token is replaced, still delivered in the query.
    expect(url.searchParams.get('sessionId')).toBe('chat-1');
    expect(url.searchParams.getAll('token')).toHaveLength(1);
    const nodeToken = url.searchParams.get('token') ?? '';
    expect(nodeToken).not.toBe(token);
    const nodeClaims = decodeJwt(nodeToken);
    expect(Object.keys(nodeClaims)).not.toContain('sessionToken');
    // Everything the VM agent reads is preserved, including the expiry and the session cap.
    expect(nodeClaims.sub).toBe(userId);
    expect(nodeClaims.workspace).toBe(workspaceId);
    expect(nodeClaims.aud).toEqual(browserClaims.aud);
    expect(nodeClaims.iss).toBe(browserClaims.iss);
    expect(nodeClaims.exp).toBe(browserClaims.exp);
    expect(browserClaims.sessionNotAfter).toBe(Math.floor(notAfter.getTime() / 1000));
    expect(nodeClaims.sessionNotAfter).toBe(browserClaims.sessionNotAfter);
    // Signed so the node's own checks pass: the Worker's key, issuer, audience and workspace.
    const verified = await verifyWorkspaceConnectionToken(nodeToken, testEnv());
    expect(verified).toEqual(expect.objectContaining({ workspace: workspaceId, subject: userId }));
    expect(verified.sessionToken).toBeUndefined();
    // The agent reads `Authorization: Bearer` before `?token=`, so the browser's header is dropped.
    expect(headers.get('authorization')).toBeNull();

    const cookie = headers.get('cookie') ?? '';
    expect(cookie).toBe(`vm_session_${workspaceId}=agent-value; theme=dark`);
    expect(cookie).not.toContain('better-auth');
    expect(cookie).not.toContain('sam_port_access');
  });

  // Deployed agents are not updated in place, so the token must pass their unchanged
  // `ValidateWorkspaceToken` (`packages/vm-agent/internal/auth/jwt.go`). The expected values come
  // from the boot config a node really gets, not from the browser token or the signer.
  it('signs a node token that a deployed VM agent accepts with its boot configuration', async () => {
    const userId = `tok-jwks-${suffix().toLowerCase()}`;
    const { workspaceId, host } = await seedVmWorkspace(userId);
    const { sessionToken } = await signedInSession(userId);
    const { token } = await signWorkspaceConnectionToken(userId, workspaceId, testEnv(), {
      sessionToken,
    });
    await call(new Request(`https://${host}/agent/ws?token=${token}`));
    const nodeToken = forwarded().url.searchParams.get('token') ?? '';
    expect(nodeToken).not.toBe(token);
    vi.unstubAllGlobals();

    const bootConfig = await buildNodeCloudInit({
      env: testEnv(),
      node: { id: 'node-boot-config', userId },
      runtimeIncarnationId: null,
      callbackToken: 'fixture-callback',
      providerName: 'hetzner',
    });
    const setting = (name: string) =>
      new RegExp(`Environment=${name}=(\\S+)`).exec(bootConfig)?.[1];
    const issuer = setting('CONTROL_PLANE_URL');
    const jwksUrl = setting('JWKS_ENDPOINT') ?? '';
    // Unset on the node, so the agent uses CONTROL_PLANE_URL as issuer and this default
    // audience (`packages/vm-agent/internal/config/config_load.go`).
    expect(setting('JWT_ISSUER')).toBeUndefined();
    expect(setting('JWT_AUDIENCE')).toBeUndefined();
    expect(issuer).toBeDefined();

    const jwks = (await (await call(new Request(jwksUrl))).json()) as {
      keys: Array<{ kid: string }>;
    };
    const { kid } = decodeProtectedHeader(nodeToken);
    expect(jwks.keys.map((key) => key.kid)).toContain(kid);

    const { payload } = await jwtVerify(nodeToken, createLocalJWKSet(jwks), {
      algorithms: ['RS256'],
      audience: 'workspace-terminal',
      issuer,
      requiredClaims: ['exp', 'sub', 'workspace'],
    });
    expect(payload.workspace).toBe(workspaceId);
    expect(payload.sub).toBe(userId);
    // The agent refuses a `node` claim that is not its own id, and this token names no node.
    expect(payload.node).toBeUndefined();
    // An uncapped browser session stays uncapped: the agent reads this claim as an int64.
    expect(payload.sessionNotAfter).toBeUndefined();
    expect(payload.sessionToken).toBeUndefined();
  });

  it("does not forward the user's own token for a different workspace", async () => {
    const userId = `tok-cross-${suffix().toLowerCase()}`;
    const target = await seedVmWorkspace(userId);
    const other = await seedVmWorkspace(userId);
    const { cookie, sessionToken } = await signedInSession(userId);
    const { token } = await signWorkspaceConnectionToken(userId, other.workspaceId, testEnv(), {
      sessionToken,
    });

    const response = await call(
      new Request(`https://${target.host}/agent/ws?token=${token}`, { headers: { Cookie: cookie } })
    );

    expect(response.status).toBe(200);
    expect(forwarded().url.searchParams.has('token')).toBe(false);
  });

  it('drops an unverifiable token and still serves the signed-in user', async () => {
    const userId = `tok-stale-${suffix().toLowerCase()}`;
    const { host } = await seedVmWorkspace(userId);
    const { cookie } = await signedInSession(userId);

    const response = await call(
      new Request(`https://${host}/agent/ws?token=not-a-jwt`, { headers: { Cookie: cookie } })
    );

    expect(response.status).toBe(200);
    expect(forwarded().url.searchParams.has('token')).toBe(false);
  });

  it('refuses the re-signed token when it is presented back to the Worker', async () => {
    const userId = `tok-replay-${suffix().toLowerCase()}`;
    const { workspaceId, host } = await seedVmWorkspace(userId);
    const { sessionToken } = await signedInSession(userId);
    const { token } = await signWorkspaceConnectionToken(userId, workspaceId, testEnv(), {
      sessionToken,
    });
    await call(new Request(`https://${host}/agent/ws?token=${token}`));
    const nodeToken = forwarded().url.searchParams.get('token') ?? '';
    upstream.mockClear();

    const replay = await call(new Request(`https://${host}/agent/ws?token=${nodeToken}`));

    expect(replay.status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("drops a token that is not the signed-in user's own when the browser signs in with a session", async () => {
    const userId = `tok-sess-${suffix().toLowerCase()}`;
    const { workspaceId, host } = await seedVmWorkspace(userId);
    const { cookie } = await signedInSession(userId);
    // A valid connection token for this workspace, but minted for a different subject.
    const { token } = await signWorkspaceConnectionToken('someone-else', workspaceId, testEnv(), {
      sessionToken: 'unrelated-session',
    });

    const response = await call(
      new Request(`https://${host}/agent/ws?token=${token}`, { headers: { Cookie: cookie } })
    );
    expect(response.status).toBe(200);

    const { url, headers } = forwarded();
    expect(url.searchParams.has('token')).toBe(false);
    expect(headers.get('cookie')).toBeNull();
  });

  it("re-signs the signed-in user's own token on the session path", async () => {
    const userId = `tok-own-${suffix().toLowerCase()}`;
    const { workspaceId, host } = await seedVmWorkspace(userId);
    const { cookie, sessionToken } = await signedInSession(userId);
    const { token } = await signWorkspaceConnectionToken(userId, workspaceId, testEnv(), {
      sessionToken,
    });

    await call(
      new Request(`https://${host}/agent/ws?token=${token}`, { headers: { Cookie: cookie } })
    );

    const nodeToken = forwarded().url.searchParams.get('token') ?? '';
    expect(decodeJwt(nodeToken).sub).toBe(userId);
    expect(Object.keys(decodeJwt(nodeToken))).not.toContain('sessionToken');
  });

  it('keeps minting a port-proxy token for port hosts and strips every auth cookie there', async () => {
    const userId = `tok-port-${suffix().toLowerCase()}`;
    const { workspaceId } = await seedVmWorkspace(userId);
    const { cookie } = await signedInSession(userId);
    const portToken = await signPortAccessToken(userId, workspaceId, 3000, testEnv());
    const portHost = `ws-${workspaceId.toLowerCase()}--3000.${env.BASE_DOMAIN}`;

    const response = await call(
      new Request(`https://${portHost}/`, {
        headers: {
          Cookie: `sam_port_access=${portToken}; ${cookie}; vm_session_${workspaceId}=agent-value`,
          Authorization: 'Bearer app-own-value',
        },
      })
    );
    expect(response.status).toBe(200);

    const { url, headers } = forwarded();
    expect(url.pathname).toBe(`/workspaces/${workspaceId}/ports/3000`);
    expect(decodeJwt(url.searchParams.get('token') ?? '').sub).toBe('port-proxy');
    expect(headers.get('cookie')).toBeNull();
    // A port request goes to the user's own app, whose Authorization header is its own.
    expect(headers.get('authorization')).toBe('Bearer app-own-value');
  });
});
