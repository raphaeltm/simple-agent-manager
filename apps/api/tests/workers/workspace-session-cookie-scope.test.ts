import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../src/env';
import worker from '../../src/index';
import { signWorkspaceConnectionToken } from '../../src/services/jwt';
import { seedNode, seedSignedInUser, seedUser, seedWorkspace } from './helpers/seed-d1';

// Drives the real Worker entry point, D1 routing and workerd Responses (a Node Response
// cannot represent a 101). The agent is faked at the fetch boundary, the way an agent
// built before host-only cookies answers: session cookies carry Domain=.<BASE_DOMAIN>.
afterEach(() => vi.unstubAllGlobals());

type Runtime = 'vm' | 'cf-container';
type Upstream = (request: Request) => Response | Promise<Response>;

const sessionTokenOf = (cookie: string) => cookie.split('=')[1]!.split('.')[0]!;

let seq = 0;
async function seedRunningWorkspace(runtime: Runtime) {
  seq += 1;
  const suffix = `${runtime === 'vm' ? 'V' : 'C'}${String(seq).padStart(3, '0')}`;
  const workspaceId = `01KSC00000000000000000${suffix}`;
  const nodeId = `cookie-node-${suffix}`;
  const userId = `cookie-user-${suffix}`;
  await seedUser(userId);
  await seedNode(nodeId, userId, { status: 'running' });
  await seedWorkspace(workspaceId, nodeId, userId);
  await env.DATABASE.prepare('UPDATE nodes SET runtime = ? WHERE id = ?')
    .bind(runtime, nodeId)
    .run();
  await env.DATABASE.prepare('UPDATE workspaces SET ports_public_enabled = 1 WHERE id = ?')
    .bind(workspaceId)
    .run();
  const sessionToken = sessionTokenOf(await seedSignedInUser(userId));
  const { token } = await signWorkspaceConnectionToken(userId, workspaceId, env, { sessionToken });
  return { workspaceId, nodeId, token };
}

async function callProxy(
  runtime: Runtime,
  nodeId: string,
  url: string,
  upstream: Upstream,
  init: RequestInit = {}
) {
  const seen: Request[] = [];
  const fetchUpstream = vi.fn(async (input: RequestInfo | URL, requestInit?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, requestInit);
    seen.push(request);
    return upstream(request);
  });
  vi.stubGlobal('fetch', fetchUpstream);
  const testEnv: Env = {
    ...env,
    CF_CONTAINER_ENABLED: 'true',
    ...(runtime === 'cf-container'
      ? {
          VM_AGENT_CONTAINER: {
            idFromName: () => nodeId,
            // Upgrades use fetch(); ordinary requests use the container DO's proxyHttp RPC.
            get: () => ({
              fetch: fetchUpstream,
              proxyHttp: (request: Request) => fetchUpstream(request),
            }),
          } as unknown as Env['VM_AGENT_CONTAINER'],
        }
      : {}),
  };
  const context = createExecutionContext();
  const response = await worker.fetch(new Request(url, init), testEnv, context);
  return { response, seen, context };
}

const base = env.BASE_DOMAIN;
const legacyCookie = (name: string) =>
  `${name}=agent-session-value; Path=/; Domain=.${base}; Expires=Wed, 01 Jan 2031 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax`;

function attributes(setCookie: string) {
  return setCookie
    .split(';')
    .slice(1)
    .map((part) => part.trim().toLowerCase());
}

function expectHostOnly(setCookie: string | undefined) {
  expect(setCookie).toBeDefined();
  const attrs = attributes(setCookie!);
  expect(attrs.some((attr) => attr.startsWith('domain='))).toBe(false);
  expect(attrs).toContain('samesite=strict');
  expect(attrs).toContain('httponly');
  expect(attrs).toContain('secure');
  expect(attrs).toContain('path=/');
  // The value and lifetime the agent chose are kept.
  expect(setCookie!.split(';')[0]).toMatch(/=agent-session-value$/);
  expect(attrs).toContain('expires=wed, 01 jan 2031 00:00:00 gmt');
}

function expectDomainClear(setCookies: string[], name: string) {
  const clear = setCookies.find(
    (cookie) => cookie.startsWith(`${name}=;`) && /domain=/i.test(cookie)
  );
  expect(clear, `domain-wide clear for ${name}`).toBeDefined();
  const attrs = attributes(clear!);
  expect(attrs).toContain(`domain=${base}`.toLowerCase());
  expect(attrs).toContain('max-age=0');
  expect(attrs).toContain('path=/');
}

describe('workspace host: agent session cookies are host-only', () => {
  it.each(['vm', 'cf-container'] as const)(
    '%s: rewrites Domain cookies, clears the domain-wide copy, leaves other cookies alone',
    async (runtime) => {
      const { workspaceId, nodeId, token } = await seedRunningWorkspace(runtime);
      const scoped = `vm_session_${workspaceId}`;
      const appCookie = `theme=dark; Path=/; Domain=.${base}; SameSite=Lax`;
      const { response, context } = await callProxy(
        runtime,
        nodeId,
        `https://ws-${workspaceId.toLowerCase()}.${base}/workspaces/${workspaceId}/agent-sessions?token=${token}`,
        () => {
          const headers = new Headers({ 'content-type': 'application/json' });
          headers.append('set-cookie', legacyCookie(scoped));
          headers.append('set-cookie', legacyCookie('vm_session'));
          headers.append('set-cookie', appCookie);
          return new Response('[]', { status: 200, headers });
        }
      );
      await waitOnExecutionContext(context);

      expect(response.status).toBe(200);
      expect(await response.text()).toBe('[]');
      expect(response.headers.get('content-type')).toBe('application/json');
      const setCookies = response.headers.getSetCookie();
      expectHostOnly(setCookies.find((c) => c.startsWith(`${scoped}=agent`)));
      expectHostOnly(setCookies.find((c) => c.startsWith('vm_session=agent')));
      expectDomainClear(setCookies, scoped);
      expectDomainClear(setCookies, 'vm_session');
      // Control: a cookie that is not an agent session cookie passes through byte-identical.
      expect(setCookies).toContain(appCookie);
      expect(setCookies).toHaveLength(5);
    }
  );

  it.each(['vm', 'cf-container'] as const)(
    '%s: a browser presenting a session cookie gets the domain-wide copy cleared even when the agent sets nothing',
    async (runtime) => {
      const { workspaceId, nodeId, token } = await seedRunningWorkspace(runtime);
      const scoped = `vm_session_${workspaceId}`;
      const { response, seen, context } = await callProxy(
        runtime,
        nodeId,
        `https://ws-${workspaceId.toLowerCase()}.${base}/workspaces/${workspaceId}/agent-sessions?token=${token}`,
        () => new Response('[]', { status: 200 }),
        { headers: { Cookie: `${scoped}=old; vm_session=old; theme=dark` } }
      );
      await waitOnExecutionContext(context);

      expect(response.status).toBe(200);
      // The workspace host still forwards the cookies to its own agent.
      expect(seen[0]!.headers.get('cookie')).toBe(`${scoped}=old; vm_session=old; theme=dark`);
      const setCookies = response.headers.getSetCookie();
      expect(setCookies).toHaveLength(2);
      expectDomainClear(setCookies, scoped);
      expectDomainClear(setCookies, 'vm_session');
    }
  );

  it('leaves a response with no session cookies untouched', async () => {
    const { workspaceId, nodeId, token } = await seedRunningWorkspace('vm');
    const { response, context } = await callProxy(
      'vm',
      nodeId,
      `https://ws-${workspaceId.toLowerCase()}.${base}/workspaces/${workspaceId}/agent-sessions?token=${token}`,
      () => new Response('[]', { status: 200, headers: { 'set-cookie': 'theme=dark; Path=/' } }),
      { headers: { Cookie: 'theme=dark' } }
    );
    await waitOnExecutionContext(context);
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual(['theme=dark; Path=/']);
  });

  // gorilla's upgrader writes only the headers passed to Upgrade() (agent_ws.go,
  // bootlog_ws.go pass nil), so a real agent's 101 carries no Set-Cookie at all.
  function echoingUpgrade(headers: Headers = new Headers()): Upstream {
    return (request) => {
      expect(request.headers.get('upgrade')).toBe('websocket');
      const pair = new WebSocketPair();
      pair[1].accept();
      pair[1].addEventListener('message', (event) => pair[1].send(event.data));
      pair[1].addEventListener('close', () => pair[1].close());
      return new Response(null, { status: 101, headers, webSocket: pair[0] });
    };
  }

  async function expectEcho(response: Response, context: ExecutionContext) {
    const client = response.webSocket!;
    expect(client).toBeTruthy();
    client.accept();
    try {
      const echoed = new Promise<string | ArrayBuffer>((resolve) => {
        client.addEventListener('message', (event) => resolve(event.data), { once: true });
      });
      client.send('ping');
      expect(await echoed).toBe('ping');
    } finally {
      client.close(1000);
      await waitOnExecutionContext(context);
    }
  }

  it.each(['vm', 'cf-container'] as const)(
    '%s: a WebSocket upgrade from a browser holding domain-wide cookies keeps its socket and clears them',
    async (runtime) => {
      const { workspaceId, nodeId, token } = await seedRunningWorkspace(runtime);
      const scoped = `vm_session_${workspaceId}`;
      const { response, seen, context } = await callProxy(
        runtime,
        nodeId,
        `https://ws-${workspaceId.toLowerCase()}.${base}/agent/ws?token=${token}`,
        echoingUpgrade(),
        {
          headers: {
            Upgrade: 'websocket',
            Connection: 'Upgrade',
            Cookie: `${scoped}=old; vm_session=old`,
          },
        }
      );

      expect(response.status).toBe(101);
      expect(seen[0]!.headers.get('cookie')).toBe(`${scoped}=old; vm_session=old`);
      const setCookies = response.headers.getSetCookie();
      expect(setCookies).toHaveLength(2);
      expectDomainClear(setCookies, scoped);
      expectDomainClear(setCookies, 'vm_session');
      await expectEcho(response, context);
    }
  );

  it.each(['vm', 'cf-container'] as const)(
    '%s: a WebSocket upgrade that does carry session cookies gets them host-only',
    async (runtime) => {
      const { workspaceId, nodeId, token } = await seedRunningWorkspace(runtime);
      const scoped = `vm_session_${workspaceId}`;
      const headers = new Headers();
      headers.append('set-cookie', legacyCookie(scoped));
      headers.append('set-cookie', legacyCookie('vm_session'));
      const { response, context } = await callProxy(
        runtime,
        nodeId,
        `https://ws-${workspaceId.toLowerCase()}.${base}/agent/ws?token=${token}`,
        echoingUpgrade(headers),
        { headers: { Upgrade: 'websocket', Connection: 'Upgrade' } }
      );

      expect(response.status).toBe(101);
      const setCookies = response.headers.getSetCookie();
      expectHostOnly(setCookies.find((c) => c.startsWith(`${scoped}=agent`)));
      expectHostOnly(setCookies.find((c) => c.startsWith('vm_session=agent')));
      expectDomainClear(setCookies, scoped);
      await expectEcho(response, context);
    }
  );

  it.each(['vm', 'cf-container'] as const)(
    '%s: an agent redirect carrying a session cookie is refused, so the cookie never reaches the browser',
    async (runtime) => {
      const { workspaceId, nodeId, token } = await seedRunningWorkspace(runtime);
      const { response, context } = await callProxy(
        runtime,
        nodeId,
        `https://ws-${workspaceId.toLowerCase()}.${base}/workspaces/${workspaceId}/files/list?token=${token}`,
        () =>
          new Response(null, {
            status: 302,
            headers: {
              location: `https://ws-${workspaceId.toLowerCase()}.${base}/elsewhere`,
              'set-cookie': legacyCookie(`vm_session_${workspaceId}`),
            },
          })
      );
      await waitOnExecutionContext(context);
      expect(response.status).toBe(502);
      expect((await response.json()) as { error: string }).toMatchObject({
        error: 'NODE_REDIRECT_REFUSED',
      });
      expect(response.headers.getSetCookie()).toEqual([]);
    }
  );
});

describe("workspace host: the Worker's own answers also clear domain-wide session cookies", () => {
  const legacyRequestCookies = (workspaceId: string) => ({
    Cookie: `vm_session_${workspaceId}=old; vm_session=old; theme=dark`,
  });

  function expectOnlyClears(response: Response, workspaceId: string) {
    const setCookies = response.headers.getSetCookie();
    expect(setCookies).toHaveLength(2);
    expectDomainClear(setCookies, `vm_session_${workspaceId}`);
    expectDomainClear(setCookies, 'vm_session');
  }

  it('an invalid connection token answers 401 with the clears', async () => {
    const { workspaceId, nodeId } = await seedRunningWorkspace('vm');
    const { response, seen, context } = await callProxy(
      'vm',
      nodeId,
      `https://ws-${workspaceId.toLowerCase()}.${base}/workspaces/${workspaceId}/agent-sessions?token=not-a-token`,
      () => new Response('unreachable', { status: 200 }),
      { headers: legacyRequestCookies(workspaceId) }
    );
    await waitOnExecutionContext(context);
    expect(response.status).toBe(401);
    expect(seen).toHaveLength(0);
    expectOnlyClears(response, workspaceId);
  });

  it('a workspace the caller does not own answers 404 with the clears', async () => {
    const { workspaceId, nodeId } = await seedRunningWorkspace('vm');
    const otherUser = `cookie-other-${workspaceId.slice(-4)}`;
    await seedUser(otherUser);
    const sessionToken = sessionTokenOf(await seedSignedInUser(otherUser));
    const { token } = await signWorkspaceConnectionToken(otherUser, workspaceId, env, {
      sessionToken,
    });
    const { response, seen, context } = await callProxy(
      'vm',
      nodeId,
      `https://ws-${workspaceId.toLowerCase()}.${base}/workspaces/${workspaceId}/agent-sessions?token=${token}`,
      () => new Response('unreachable', { status: 200 }),
      { headers: legacyRequestCookies(workspaceId) }
    );
    await waitOnExecutionContext(context);
    expect(response.status).toBe(404);
    expect(seen).toHaveLength(0);
    expectOnlyClears(response, workspaceId);
  });

  it('a workspace that is not running answers 503 with the clears', async () => {
    const { workspaceId, nodeId, token } = await seedRunningWorkspace('vm');
    await env.DATABASE.prepare("UPDATE workspaces SET status = 'stopped' WHERE id = ?")
      .bind(workspaceId)
      .run();
    const { response, seen, context } = await callProxy(
      'vm',
      nodeId,
      `https://ws-${workspaceId.toLowerCase()}.${base}/workspaces/${workspaceId}/files/list?token=${token}`,
      () => new Response('unreachable', { status: 200 }),
      { headers: legacyRequestCookies(workspaceId) }
    );
    await waitOnExecutionContext(context);
    expect(response.status).toBe(503);
    expect(seen).toHaveLength(0);
    expectOnlyClears(response, workspaceId);
  });

  it.each(['vm', 'cf-container'] as const)(
    '%s: a refused agent redirect answers 502 with the clears and never the agent cookie',
    async (runtime) => {
      const { workspaceId, nodeId, token } = await seedRunningWorkspace(runtime);
      const { response, context } = await callProxy(
        runtime,
        nodeId,
        `https://ws-${workspaceId.toLowerCase()}.${base}/workspaces/${workspaceId}/files/list?token=${token}`,
        () =>
          new Response(null, {
            status: 302,
            headers: {
              location: `https://ws-${workspaceId.toLowerCase()}.${base}/elsewhere`,
              'set-cookie': legacyCookie(`vm_session_${workspaceId}`),
            },
          }),
        { headers: legacyRequestCookies(workspaceId) }
      );
      await waitOnExecutionContext(context);
      expect(response.status).toBe(502);
      expectOnlyClears(response, workspaceId);
      expect(response.headers.getSetCookie().join('\n')).not.toContain('agent-session-value');
    }
  );

  it('control: a port host answering early adds no Set-Cookie', async () => {
    const { workspaceId, nodeId } = await seedRunningWorkspace('vm');
    await env.DATABASE.prepare("UPDATE workspaces SET status = 'stopped' WHERE id = ?")
      .bind(workspaceId)
      .run();
    const { response, seen, context } = await callProxy(
      'vm',
      nodeId,
      `https://ws-${workspaceId.toLowerCase()}--3000.${base}/page`,
      () => new Response('unreachable', { status: 200 }),
      { headers: legacyRequestCookies(workspaceId) }
    );
    await waitOnExecutionContext(context);
    expect(seen).toHaveLength(0);
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.headers.getSetCookie()).toEqual([]);
  });
});

describe('port host: cookie policy unchanged', () => {
  it.each(['vm', 'cf-container'] as const)(
    '%s: app Set-Cookie headers are still dropped and session cookies are not forwarded to the app',
    async (runtime) => {
      const { workspaceId, nodeId } = await seedRunningWorkspace(runtime);
      const { response, seen, context } = await callProxy(
        runtime,
        nodeId,
        `https://ws-${workspaceId.toLowerCase()}--3000.${base}/page`,
        (request) => {
          expect(new URL(request.url).pathname).toBe(`/workspaces/${workspaceId}/ports/3000/page`);
          const headers = new Headers({ 'content-type': 'text/html' });
          headers.append('set-cookie', 'app_pref=1; Path=/');
          headers.append('set-cookie', legacyCookie(`vm_session_${workspaceId}`));
          return new Response('<p>app</p>', { status: 200, headers });
        },
        { headers: { Cookie: `vm_session_${workspaceId}=old; vm_session=old; app_pref=1` } }
      );
      await waitOnExecutionContext(context);

      expect(response.status).toBe(200);
      expect(await response.text()).toBe('<p>app</p>');
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(seen[0]!.headers.get('cookie')).toBe('app_pref=1');
    }
  );
});
