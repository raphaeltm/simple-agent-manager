import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { describe, expect, it, vi } from 'vitest';

import {
  handleSamToolsOutboundForContainer,
  recordSamToolsAuth,
  resetSamToolsAuth,
  SAM_TOOLS_AUTH_KEY,
  SAM_TOOLS_SIGN_IN_ENDED,
  type SamToolsAuthEntry,
  type SamToolsAuthStorage,
  type SamToolsAuthTransactionalStorage,
  samToolsLoopbackFrom,
} from '../../../src/durable-objects/vm-agent-container-sam-tools-forward';

const BASE_DOMAIN = 'sammy.party';
const OWNER_SESSION = '01OWNERSESSIONAAAAAAAAAAAAA';
const TOKEN = 'sam-mcp-token-value-abc123';

interface JsonRpcCall {
  id?: number;
  method: string;
  params?: { protocolVersion?: string };
}

type FakeStorage = SamToolsAuthStorage & SamToolsAuthTransactionalStorage;

function fakeStorage(initial?: Record<string, unknown>): FakeStorage {
  const map = new Map<string, unknown>(Object.entries(initial ?? {}));
  const storage: SamToolsAuthStorage = {
    get: async <T>(key: string) => map.get(key) as T | undefined,
    put: async (key: string, value: unknown) => {
      map.set(key, value);
    },
  };
  // One transaction at a time, as the platform runs them.
  let chain: Promise<unknown> = Promise.resolve();
  return {
    ...storage,
    transaction: <T>(closure: (txn: SamToolsAuthStorage) => Promise<T>) => {
      const run = chain.then(() => closure(storage));
      chain = run.catch(() => undefined);
      return run;
    },
  };
}

function storageWithAuth(agentSessionId = OWNER_SESSION, token = TOKEN): FakeStorage {
  return fakeStorage({
    [SAM_TOOLS_AUTH_KEY]: [{ agentSessionId, token }] satisfies SamToolsAuthEntry[],
  });
}

/** A mocked loopback that records the Request it was handed. */
function mockFetch(response: () => Response = () => new Response('upstream-ok', { status: 200 })) {
  return vi.fn(async (_request: Request) => response());
}

function interceptedRequest(path: string, init?: RequestInit): Request {
  return new Request(`http://sam-tools.internal${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
    ...init,
  });
}

describe('handleSamToolsOutboundForContainer', () => {
  it('owner path: forwards to the real MCP surface with the token attached', async () => {
    const fetchImpl = mockFetch();
    const { response: res, outcome } = await handleSamToolsOutboundForContainer(
      interceptedRequest(`/s/${OWNER_SESSION}/mcp`),
      storageWithAuth(),
      BASE_DOMAIN,
      fetchImpl
    );

    expect(res.status).toBe(200);
    expect(outcome).toBe('forwarded');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const forwarded = fetchImpl.mock.calls[0][0];
    expect(forwarded.url).toBe(`https://api.${BASE_DOMAIN}/mcp`);
    expect(forwarded.method).toBe('POST');
    expect(forwarded.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
    // Host of the intercepted internal address must not leak upstream.
    expect(forwarded.headers.get('host')).toBeNull();
    expect(forwarded.headers.get('content-type')).toBe('application/json');
  });

  it('attack: a foreign session id gets a non-disclosing 404 and is never forwarded', async () => {
    const fetchImpl = mockFetch();
    const { response: res, outcome } = await handleSamToolsOutboundForContainer(
      interceptedRequest('/s/01FOREIGNSESSIONBBBBBBBBBBB/mcp'),
      storageWithAuth(), // auth recorded for OWNER_SESSION
      BASE_DOMAIN,
      fetchImpl
    );

    expect(res.status).toBe(404);
    expect(outcome).toBe('foreign_session');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('owner control and attack are discriminating: same storage, only the owner session forwards', async () => {
    // One fixture, two addresses — proves the guard keys on the recorded session, not on
    // "any request reaches the upstream". Removing the ownership conjunct would make the
    // foreign case forward and fail this test.
    const storage = storageWithAuth();
    const ownerFetch = mockFetch();
    const attackFetch = mockFetch();

    const { response: owner } = await handleSamToolsOutboundForContainer(
      interceptedRequest(`/s/${OWNER_SESSION}/mcp`),
      storage,
      BASE_DOMAIN,
      ownerFetch
    );
    const { response: attack, outcome: attackOutcome } = await handleSamToolsOutboundForContainer(
      interceptedRequest('/s/01DIFFERENTSESSIONCCCCCCCCC/mcp'),
      storage,
      BASE_DOMAIN,
      attackFetch
    );

    expect(owner.status).toBe(200);
    expect(ownerFetch).toHaveBeenCalledTimes(1);
    expect(attack.status).toBe(404);
    expect(attackOutcome).toBe('foreign_session');
    expect(attackFetch).not.toHaveBeenCalled();
  });

  it('fail closed: no auth recorded yet returns 404 without forwarding', async () => {
    const fetchImpl = mockFetch();
    const { response: res, outcome } = await handleSamToolsOutboundForContainer(
      interceptedRequest(`/s/${OWNER_SESSION}/mcp`),
      fakeStorage(), // nothing recorded
      BASE_DOMAIN,
      fetchImpl
    );

    expect(res.status).toBe(404);
    expect(outcome).toBe('no_auth_recorded');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects a malformed address (wrong host) without forwarding', async () => {
    const fetchImpl = mockFetch();
    const { response: res, outcome } = await handleSamToolsOutboundForContainer(
      new Request('http://evil.internal/s/' + OWNER_SESSION + '/mcp', { method: 'POST' }),
      storageWithAuth(),
      BASE_DOMAIN,
      fetchImpl
    );

    expect(res.status).toBe(404);
    expect(outcome).toBe('malformed_address');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects a crafted non-mcp path without forwarding', async () => {
    const fetchImpl = mockFetch();
    const { response: res, outcome } = await handleSamToolsOutboundForContainer(
      interceptedRequest(`/s/${OWNER_SESSION}/admin`),
      storageWithAuth(),
      BASE_DOMAIN,
      fetchImpl
    );

    expect(res.status).toBe(404);
    expect(outcome).toBe('malformed_address');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('forwards the webhook-claim sub-path and preserves the query string', async () => {
    const fetchImpl = mockFetch();
    await handleSamToolsOutboundForContainer(
      interceptedRequest(`/s/${OWNER_SESSION}/mcp/webhook-claims/claim-42?foo=bar`),
      storageWithAuth(),
      BASE_DOMAIN,
      fetchImpl
    );

    const forwarded = fetchImpl.mock.calls[0][0];
    expect(forwarded.url).toBe(`https://api.${BASE_DOMAIN}/mcp/webhook-claims/claim-42?foo=bar`);
  });

  it('replaces any client-supplied Authorization header with the real token', async () => {
    const fetchImpl = mockFetch();
    await handleSamToolsOutboundForContainer(
      interceptedRequest(`/s/${OWNER_SESSION}/mcp`, {
        headers: { authorization: 'Bearer attacker-supplied', 'content-type': 'application/json' },
      }),
      storageWithAuth(),
      BASE_DOMAIN,
      fetchImpl
    );

    const forwarded = fetchImpl.mock.calls[0][0];
    expect(forwarded.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
  });

  it('attack: no header that says who is calling, or from where, reaches the API', async () => {
    const forged: Record<string, string> = {
      authorization: 'Bearer forged',
      'proxy-authorization': 'Bearer forged',
      'x-api-key': 'forged',
      cookie: 'session=forged',
      host: 'forged.example',
      origin: 'https://app.sammy.party',
      referer: 'https://app.sammy.party/forged',
      'sec-fetch-site': 'same-origin',
      'user-agent': 'forged-agent',
      forwarded: 'for=203.0.113.7;host=forged.example;proto=https',
      'x-forwarded-for': '203.0.113.7',
      'x-forwarded-host': 'forged.example',
      'x-forwarded-proto': 'http',
      'x-real-ip': '203.0.113.7',
      'true-client-ip': '203.0.113.7',
      'cf-connecting-ip': '203.0.113.7',
      'cf-connecting-ipv6': '2001:db8::7',
      'cf-ipcountry': 'XX',
      'cf-ray': 'forged-ray',
      'cf-visitor': '{"scheme":"http"}',
      'cf-worker': 'forged.example',
      'cf-access-jwt-assertion': 'forged',
      'x-request-id': 'forged-request',
      'x-sam-node-id': 'forged-node',
      'x-sam-workspace-id': 'forged-workspace',
      'x-not-thought-of-yet': 'forged',
    };
    const needed = {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'last-event-id': 'event-7',
      'mcp-protocol-version': '2025-06-18',
      'mcp-session-id': 'mcp-session-1',
    };
    const request = interceptedRequest(`/s/${OWNER_SESSION}/mcp`, {
      headers: { ...forged, ...needed },
    });
    // Liveness: the forged headers really are on the request the handler receives.
    expect(Object.keys(forged).filter((name) => !request.headers.has(name))).toEqual([]);

    const fetchImpl = mockFetch();
    await handleSamToolsOutboundForContainer(request, storageWithAuth(), BASE_DOMAIN, fetchImpl);

    expect(Object.fromEntries(fetchImpl.mock.calls[0][0].headers)).toEqual({
      ...needed,
      authorization: `Bearer ${TOKEN}`,
    });
  });

  it('answers for each session the container runs with that session’s own token', async () => {
    const storage = storageWithAuth(OWNER_SESSION, 'token-one');
    await recordSamToolsAuth(storage, '01SECONDSESSIONDDDDDDDDDDD', 'token-two');

    for (const [session, token] of [
      [OWNER_SESSION, 'token-one'],
      ['01SECONDSESSIONDDDDDDDDDDD', 'token-two'],
    ]) {
      const fetchImpl = mockFetch();
      const { outcome } = await handleSamToolsOutboundForContainer(
        interceptedRequest(`/s/${session}/mcp`),
        storage,
        BASE_DOMAIN,
        fetchImpl
      );
      expect(outcome).toBe('forwarded');
      expect(fetchImpl.mock.calls[0][0].headers.get('authorization')).toBe(`Bearer ${token}`);
    }

    const attackFetch = mockFetch();
    const attack = await handleSamToolsOutboundForContainer(
      interceptedRequest('/s/01FOREIGNSESSIONBBBBBBBBBBB/mcp'),
      storage,
      BASE_DOMAIN,
      attackFetch
    );
    expect(attack.outcome).toBe('foreign_session');
    expect(attackFetch).not.toHaveBeenCalled();
  });

  it('strips a set-cookie the API answers with, keeping status and body', async () => {
    const fetchImpl = mockFetch(
      () =>
        new Response('{"ok":true}', {
          status: 202,
          headers: { 'set-cookie': 'session=abc', 'content-type': 'application/json' },
        })
    );
    const { response: res, outcome } = await handleSamToolsOutboundForContainer(
      interceptedRequest(`/s/${OWNER_SESSION}/mcp`),
      storageWithAuth(),
      BASE_DOMAIN,
      fetchImpl
    );

    expect(res.status).toBe(202);
    expect(outcome).toBe('forwarded');
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(await res.text()).toBe('{"ok":true}');
  });

  // Nothing renews an Instant chat's token. In one that stays awake past the token's hard lifetime
  // the agent must read what happened and what to do, not "not your session" or a sign-in prompt.
  it('tells the chat’s own MCP client why SAM tools stopped when SAM refuses the token', async () => {
    let expired = false;
    const outcomes: string[] = [];
    const loopback = async (request: Request) => {
      if (expired) return Response.json({ error: 'Unauthorized' }, { status: 401 });
      const call = request.method === 'POST' ? ((await request.json()) as JsonRpcCall) : null;
      if (call?.id === undefined) return new Response(null, { status: call ? 202 : 405 });
      const result =
        call.method === 'initialize'
          ? {
              protocolVersion: call.params?.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: 'sam', version: '1' },
            }
          : { content: [{ type: 'text', text: 'worked' }] };
      return Response.json({ jsonrpc: '2.0', id: call.id, result });
    };
    const client = new Client({ name: 'agent', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://sam-tools.internal/s/${OWNER_SESSION}/mcp`),
        {
          fetch: async (url, init) => {
            const { response, outcome } = await handleSamToolsOutboundForContainer(
              new Request(url, init),
              storageWithAuth(),
              BASE_DOMAIN,
              loopback
            );
            outcomes.push(outcome);
            return response;
          },
        }
      )
    );
    const call = () => client.callTool({ name: 'workspace_read', arguments: {} });
    expect(JSON.stringify(await call())).toContain('worked');

    expired = true;
    const error = await call().then(
      () => null,
      (e: Error) => e
    );
    expect(error?.message).toContain(SAM_TOOLS_SIGN_IN_ENDED);
    expect(error?.message).not.toContain(TOKEN);
    expect(outcomes.at(-1)).toBe('sign_in_refused');
    expect(outcomes.slice(0, -1)).not.toContain('sign_in_refused');
    await client.close();
  });

  it('streams the call’s body through and never follows a redirect with the token', async () => {
    const intercepted = interceptedRequest(`/s/${OWNER_SESSION}/mcp`);
    const buffered = vi.spyOn(intercepted, 'arrayBuffer');
    const fetchImpl = mockFetch();
    await handleSamToolsOutboundForContainer(
      intercepted,
      storageWithAuth(),
      BASE_DOMAIN,
      fetchImpl
    );

    const forwarded = fetchImpl.mock.calls[0][0];
    expect(forwarded.redirect).toBe('manual');
    expect(buffered).not.toHaveBeenCalled();
    expect(await forwarded.json()).toEqual({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  });

  it('answers 502 once when the forward throws, naming the cause but not the token', async () => {
    const fetchImpl = vi.fn(async (_request: Request): Promise<Response> => {
      throw new Error('loopback reset');
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { response: res, outcome } = await handleSamToolsOutboundForContainer(
      interceptedRequest(`/s/${OWNER_SESSION}/mcp`),
      storageWithAuth(),
      BASE_DOMAIN,
      fetchImpl
    );

    expect(res.status).toBe(502);
    expect(outcome).toBe('forward_failed');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const lines = JSON.stringify(logged.mock.calls);
    expect(lines).toContain('sam_tools.outbound_forward_failed');
    expect(lines).toContain('loopback reset');
    expect(lines + (await res.text())).not.toContain(TOKEN);
    logged.mockRestore();
  });

  it('fail closed: no loopback binding returns 404 for an owner request', async () => {
    const { response: res, outcome } = await handleSamToolsOutboundForContainer(
      interceptedRequest(`/s/${OWNER_SESSION}/mcp`),
      storageWithAuth(),
      BASE_DOMAIN,
      null
    );

    expect(res.status).toBe(404);
    expect(outcome).toBe('no_loopback');
  });
});

describe('samToolsLoopbackFrom', () => {
  it('returns null when the runtime gives no default export', () => {
    expect(samToolsLoopbackFrom(undefined)).toBeNull();
    expect(samToolsLoopbackFrom(null)).toBeNull();
    expect(samToolsLoopbackFrom({ default: null })).toBeNull();
    expect(samToolsLoopbackFrom({})).toBeNull();
    expect(samToolsLoopbackFrom({ default: {} })).toBeNull();
    expect(samToolsLoopbackFrom({ default: { fetch: 'not-a-function' } })).toBeNull();
  });

  // On workerd the binding is a callable stub, so its `typeof` is 'function'
  // (`tests/workers/sam-tools-loopback-workerd.test.ts` runs the real one).
  it.each([
    ['an object', (fetch: unknown) => ({ fetch })],
    ['a callable stub', (fetch: unknown) => Object.assign(() => undefined, { fetch })],
  ])('forwards through the default export fetch when it is %s', async (_shape, bind) => {
    const fetchSpy = vi.fn(async (_request: Request) => new Response('loop', { status: 200 }));
    const loopback = samToolsLoopbackFrom({ default: bind(fetchSpy) });
    const request = new Request('https://api.sammy.party/mcp', { method: 'POST' });

    const res = await loopback!(request);

    expect(await res.text()).toBe('loop');
    expect(fetchSpy).toHaveBeenCalledWith(request);
  });

  it('accepts an exports value that is itself callable', async () => {
    const fetchSpy = vi.fn(async (_request: Request) => new Response('loop', { status: 200 }));
    const loopback = samToolsLoopbackFrom(
      Object.assign(() => undefined, { default: { fetch: fetchSpy } })
    );

    expect(await (await loopback!(new Request('https://api.sammy.party/mcp'))).text()).toBe('loop');
  });
});

describe('recordSamToolsAuth', () => {
  const SECOND_SESSION = '01SECONDSESSIONDDDDDDDDDDD';

  it('records a session, and replaces only that session’s earlier token', async () => {
    const storage = fakeStorage();
    await recordSamToolsAuth(storage, OWNER_SESSION, 'old-token');
    await recordSamToolsAuth(storage, SECOND_SESSION, 'second-token');
    await recordSamToolsAuth(storage, OWNER_SESSION, 'new-token');

    expect(await storage.get<SamToolsAuthEntry[]>(SAM_TOOLS_AUTH_KEY)).toEqual([
      { agentSessionId: SECOND_SESSION, token: 'second-token' },
      { agentSessionId: OWNER_SESSION, token: 'new-token' },
    ]);
  });

  it('keeps both sessions when two are recorded at the same time', async () => {
    const storage = fakeStorage();
    await Promise.all([
      recordSamToolsAuth(storage, OWNER_SESSION, TOKEN),
      recordSamToolsAuth(storage, SECOND_SESSION, 'second-token'),
    ]);

    expect(await storage.get<SamToolsAuthEntry[]>(SAM_TOOLS_AUTH_KEY)).toHaveLength(2);
  });
});

describe('resetSamToolsAuth', () => {
  it('leaves only the restored session, so an ended container’s entries stop answering', async () => {
    const storage = storageWithAuth('01ENDEDSESSIONEEEEEEEEEEEE', 'ended-token');
    await resetSamToolsAuth(storage, { agentSessionId: OWNER_SESSION, token: TOKEN });

    expect(await storage.get<SamToolsAuthEntry[]>(SAM_TOOLS_AUTH_KEY)).toEqual([
      { agentSessionId: OWNER_SESSION, token: TOKEN },
    ]);
  });

  it('leaves nothing when the woken chat gets the direct configuration', async () => {
    const storage = storageWithAuth();
    await resetSamToolsAuth(storage, null);

    const { outcome } = await handleSamToolsOutboundForContainer(
      interceptedRequest(`/s/${OWNER_SESSION}/mcp`),
      storage,
      BASE_DOMAIN,
      mockFetch()
    );
    expect(outcome).toBe('no_auth_recorded');
  });
});
