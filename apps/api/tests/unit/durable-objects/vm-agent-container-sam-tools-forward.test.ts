import { describe, expect, it, vi } from 'vitest';

import {
  handleSamToolsOutboundForContainer,
  recordSamToolsAuth,
  SAM_TOOLS_AUTH_KEY,
  type SamToolsAuthEntry,
  type SamToolsAuthStorage,
} from '../../../src/durable-objects/vm-agent-container-sam-tools-forward';

const BASE_DOMAIN = 'sammy.party';
const OWNER_SESSION = '01OWNERSESSIONAAAAAAAAAAAAA';
const TOKEN = 'sam-mcp-token-value-abc123';

function fakeStorage(initial?: Record<string, unknown>): SamToolsAuthStorage {
  const map = new Map<string, unknown>(Object.entries(initial ?? {}));
  return {
    get: async <T>(key: string) => map.get(key) as T | undefined,
    put: async (key: string, value: unknown) => {
      map.set(key, value);
    },
  };
}

function storageWithAuth(agentSessionId = OWNER_SESSION, token = TOKEN): SamToolsAuthStorage {
  return fakeStorage({
    [SAM_TOOLS_AUTH_KEY]: { agentSessionId, token } satisfies SamToolsAuthEntry,
  });
}

/** A mocked upstream fetch that records the Request it was handed. */
function mockFetch() {
  return vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
    return new Response('upstream-ok', { status: 200 });
  }) as unknown as typeof fetch;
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
    const res = await handleSamToolsOutboundForContainer(
      interceptedRequest(`/s/${OWNER_SESSION}/mcp`),
      storageWithAuth(),
      BASE_DOMAIN,
      fetchImpl
    );

    expect(res.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const forwarded = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0] as Request;
    expect(forwarded.url).toBe(`https://api.${BASE_DOMAIN}/mcp`);
    expect(forwarded.method).toBe('POST');
    expect(forwarded.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
    // Host of the intercepted internal address must not leak upstream.
    expect(forwarded.headers.get('host')).toBeNull();
    expect(forwarded.headers.get('content-type')).toBe('application/json');
  });

  it('attack: a foreign session id gets a non-disclosing 404 and is never forwarded', async () => {
    const fetchImpl = mockFetch();
    const res = await handleSamToolsOutboundForContainer(
      interceptedRequest('/s/01FOREIGNSESSIONBBBBBBBBBBB/mcp'),
      storageWithAuth(), // auth recorded for OWNER_SESSION
      BASE_DOMAIN,
      fetchImpl
    );

    expect(res.status).toBe(404);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('owner control and attack are discriminating: same storage, only the owner session forwards', async () => {
    // One fixture, two addresses — proves the guard keys on the recorded session, not on
    // "any request reaches the upstream". Removing the ownership conjunct would make the
    // foreign case forward and fail this test.
    const storage = storageWithAuth();
    const ownerFetch = mockFetch();
    const attackFetch = mockFetch();

    const owner = await handleSamToolsOutboundForContainer(
      interceptedRequest(`/s/${OWNER_SESSION}/mcp`),
      storage,
      BASE_DOMAIN,
      ownerFetch
    );
    const attack = await handleSamToolsOutboundForContainer(
      interceptedRequest('/s/01DIFFERENTSESSIONCCCCCCCCC/mcp'),
      storage,
      BASE_DOMAIN,
      attackFetch
    );

    expect(owner.status).toBe(200);
    expect(ownerFetch).toHaveBeenCalledTimes(1);
    expect(attack.status).toBe(404);
    expect(attackFetch).not.toHaveBeenCalled();
  });

  it('fail closed: no auth recorded yet returns 404 without forwarding', async () => {
    const fetchImpl = mockFetch();
    const res = await handleSamToolsOutboundForContainer(
      interceptedRequest(`/s/${OWNER_SESSION}/mcp`),
      fakeStorage(), // nothing recorded
      BASE_DOMAIN,
      fetchImpl
    );

    expect(res.status).toBe(404);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects a malformed address (wrong host) without forwarding', async () => {
    const fetchImpl = mockFetch();
    const res = await handleSamToolsOutboundForContainer(
      new Request('http://evil.internal/s/' + OWNER_SESSION + '/mcp', { method: 'POST' }),
      storageWithAuth(),
      BASE_DOMAIN,
      fetchImpl
    );

    expect(res.status).toBe(404);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects a crafted non-mcp path without forwarding', async () => {
    const fetchImpl = mockFetch();
    const res = await handleSamToolsOutboundForContainer(
      interceptedRequest(`/s/${OWNER_SESSION}/admin`),
      storageWithAuth(),
      BASE_DOMAIN,
      fetchImpl
    );

    expect(res.status).toBe(404);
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

    const forwarded = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0] as Request;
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

    const forwarded = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0] as Request;
    expect(forwarded.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
  });
});

describe('recordSamToolsAuth', () => {
  it('stores the agent session id and token under the auth key', async () => {
    const storage = fakeStorage();
    await recordSamToolsAuth(storage, OWNER_SESSION, TOKEN);
    const stored = await storage.get<SamToolsAuthEntry>(SAM_TOOLS_AUTH_KEY);
    expect(stored).toEqual({ agentSessionId: OWNER_SESSION, token: TOKEN });
  });

  it('replaces a prior entry (rotation on wake)', async () => {
    const storage = storageWithAuth(OWNER_SESSION, 'old-token');
    await recordSamToolsAuth(storage, OWNER_SESSION, 'new-token');
    const stored = await storage.get<SamToolsAuthEntry>(SAM_TOOLS_AUTH_KEY);
    expect(stored).toEqual({ agentSessionId: OWNER_SESSION, token: 'new-token' });
  });
});
