/**
 * Workspace proxy: cf-container (Instant) port routes.
 *
 * Drives the real Worker fetch handler for ws-<id>--<port> requests on a
 * workspace with public ports enabled, and captures what reaches the vm-agent
 * container binding. Verifies:
 * - the container vm-agent's own port is refused before any token is minted or
 *   the container is called (the port comes from the container config, not a constant)
 * - a dev-server port is still proxied, with the relay marker the vm-agent uses to
 *   withhold loopback trust
 * - non-port container routes carry the same marker
 * - VM runtime routing for the same port number is unchanged
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockGetSession = vi.fn();
const mockVerifyWorkspaceConnectionToken = vi.fn();
const mockSignWorkspaceConnectionToken = vi.fn();
// The token forwarded to the node is re-signed without the session claim.
const mockSignWorkspaceConnectionTokenForNode = vi.fn(async () => 'node-connection-token');
const mockVerifyPortAccessToken = vi.fn();
let workspaceResult: {
  nodeId: string;
  status: string;
  userId?: string;
  portsPublicEnabled?: boolean;
  projectId?: string | null;
} | null = null;
let agentVersion: string | null = null;
let nodeRuntime: 'vm' | 'cf-container' = 'cf-container';
const terminalSessionResult = {
  sessionId: 'session-1',
  userId: 'user-1',
  expiresAt: new Date(Date.now() + 60 * 60_000),
  userRole: 'user',
  userStatus: 'active',
};

vi.mock('../../src/auth', () => ({
  createAuth: vi.fn(() => ({ api: { getSession: mockGetSession } })),
}));

vi.mock('../../src/services/jwt', () => ({
  verifyWorkspaceConnectionToken: mockVerifyWorkspaceConnectionToken,
  signWorkspaceConnectionToken: mockSignWorkspaceConnectionToken,
  signWorkspaceConnectionTokenForNode: mockSignWorkspaceConnectionTokenForNode,
  verifyPortAccessToken: mockVerifyPortAccessToken,
}));

vi.mock('cloudflare:workers', () => ({ DurableObject: class {}, WorkerEntrypoint: class {} }), {
  virtual: true,
});
vi.mock('@cloudflare/sandbox', () => ({ Sandbox: class {} }));
vi.mock('@cloudflare/containers', () => ({
  Container: class {},
  switchPort: vi.fn((request: Request) => request),
}));

vi.mock('drizzle-orm/d1', () => ({
  drizzle: vi.fn(() => ({
    select: vi.fn((selection?: Record<string, unknown>) => {
      const getResult = async () => {
        if (selection && 'runtime' in selection) return { runtime: nodeRuntime, agentVersion };
        if (selection && 'sessionId' in selection) return terminalSessionResult;
        if (selection && 'value' in selection) return null;
        return workspaceResult;
      };
      const chain = {
        from: vi.fn(() => chain),
        innerJoin: vi.fn(() => chain),
        where: vi.fn(() => chain),
        get: vi.fn(getResult),
      };
      return chain;
    }),
  })),
}));

const worker = await import('../../src/index');

const WORKSPACE_ID = '01KR1000000000000000000001';
const proxyHttp = vi.fn();
const containerFetch = vi.fn();
const containerBinding = {
  idFromName: vi.fn(() => 'do-id'),
  get: vi.fn(() => ({ proxyHttp, fetch: containerFetch })),
};

function containerEnv(overrides: Record<string, string> = {}) {
  return {
    BASE_DOMAIN: 'workspaces.example.com',
    DATABASE: {},
    VM_AGENT_PROTOCOL: 'https',
    VM_AGENT_PORT: '8443',
    CF_CONTAINER_ENABLED: 'true',
    VM_AGENT_CONTAINER: containerBinding,
    ...overrides,
  };
}

function publicPortRequest(port: number, path = '/git-credential?host=github.com') {
  return new Request(
    `https://ws-${WORKSPACE_ID.toLowerCase()}--${port}.workspaces.example.com${path}`
  );
}

function forwardedRequest(runtime: 'vm' | 'cf-container'): Request {
  if (runtime === 'cf-container') return proxyHttp.mock.calls[0]![0] as Request;
  const [url, options] = vi.mocked(fetch).mock.calls[0]!;
  return new Request(url, options);
}

describe('cf-container workspace port routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    nodeRuntime = 'cf-container';
    agentVersion = null;
    workspaceResult = {
      nodeId: 'node-1',
      status: 'running',
      userId: 'user-1',
      portsPublicEnabled: true,
    };
    mockGetSession.mockResolvedValue(null);
    mockVerifyWorkspaceConnectionToken.mockRejectedValue(new Error('Invalid token'));
    mockSignWorkspaceConnectionToken.mockResolvedValue({
      token: 'backend-port-token',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    proxyHttp.mockImplementation(async () => new Response('proxied', { status: 200 }));
    containerFetch.mockImplementation(async () => new Response('upgraded', { status: 200 }));
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('vm proxied', { status: 200 }))
    );
  });

  it.each(['vm', 'cf-container'] as const)(
    'preserves %s control cache revalidation',
    async (runtime) => {
      nodeRuntime = runtime;
      mockGetSession.mockResolvedValue({ user: { id: 'user-1', status: 'active' } });
      const cached = () => new Response(null, { status: 304, headers: { etag: '"cached"' } });
      proxyHttp.mockImplementation(async () => cached());
      vi.mocked(fetch).mockImplementation(async () => cached());
      const response = await worker.default.fetch(
        new Request(`https://ws-${WORKSPACE_ID}.workspaces.example.com/files`),
        containerEnv()
      );
      expect(response.status).toBe(304);
      expect(response.headers.get('etag')).toBe('"cached"');
      const forwarded = forwardedRequest(runtime);
      expect(forwarded.redirect).toBe('manual');
    }
  );

  it.each(['vm', 'cf-container'] as const)(
    'refuses old %s agent token-bearing redirects',
    async (runtime) => {
      nodeRuntime = runtime;
      const redirect = () =>
        new Response('<a href="?token=backend-port-token">moved</a>', {
          status: 307,
          headers: { location: '/workspaces/ws/ports/3000/?token=backend-port-token' },
        });
      proxyHttp.mockImplementation(async () => redirect());
      vi.mocked(fetch).mockImplementation(async () => redirect());
      const response = await worker.default.fetch(publicPortRequest(3000, '//app'), containerEnv());
      expect(response.status).toBe(502);
      expect(response.headers.get('location')).toBeNull();
      expect(await response.text()).not.toContain('backend-port-token');
      expect(runtime === 'vm' ? vi.mocked(fetch) : proxyHttp).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['vm', 'cf-container'] as const)(
    'refuses %s control redirects, including caller follow mode',
    async (runtime) => {
      nodeRuntime = runtime;
      mockGetSession.mockResolvedValue({ user: { id: 'user-1', status: 'active' } });
      const redirect = () =>
        new Response('moved', {
          status: 307,
          headers: { location: 'https://unvetted.example/health' },
        });
      proxyHttp.mockImplementation(async () => redirect());
      vi.mocked(fetch).mockImplementation(async () => redirect());
      const response = await worker.default.fetch(
        new Request(`https://ws-${WORKSPACE_ID}.workspaces.example.com/health`, {
          redirect: 'follow',
        }),
        containerEnv()
      );
      expect(response.status).toBe(502);
      expect(response.headers.get('location')).toBeNull();
      const forwarded = forwardedRequest(runtime);
      expect(forwarded.redirect).toBe('manual');
    }
  );

  it.each(['vm', 'cf-container'] as const)(
    'strips SAM cookies and returns preview redirects for %s',
    async (runtime) => {
      nodeRuntime = runtime;
      const redirectResponse = () =>
        new Response(null, { status: 302, headers: { location: '/assets/probe.txt' } });
      proxyHttp.mockImplementation(async () => redirectResponse());
      vi.mocked(fetch).mockImplementation(async () => redirectResponse());
      const request = publicPortRequest(3000, '/redirect');
      request.headers.set(
        'cookie',
        'sam_port_access=preview; vm_session=legacy; vm_session_ws=scoped; __Secure-better-auth.session_token=login; __Host-better-auth.session_data=data; app_session=app; theme=dark'
      );
      const response = await worker.default.fetch(request, containerEnv());
      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe('/assets/probe.txt');
      const forwarded = forwardedRequest(runtime);
      expect(forwarded.headers.get('cookie')).toBe('app_session=app; theme=dark');
      expect(forwarded.redirect).toBe('manual');
    }
  );

  it('refuses the container vm-agent port on a public port route', async () => {
    const response = await worker.default.fetch(publicPortRequest(8080), containerEnv());

    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe('PORT_RESERVED');
    expect(proxyHttp).not.toHaveBeenCalled();
    expect(mockSignWorkspaceConnectionToken).not.toHaveBeenCalled();
  });

  it('derives the reserved port from the container config', async () => {
    const env = containerEnv({ CF_CONTAINER_VM_AGENT_PORT: '9090' });

    const reserved = await worker.default.fetch(publicPortRequest(9090), env);
    expect(reserved.status).toBe(403);
    expect(proxyHttp).not.toHaveBeenCalled();

    const ordinary = await worker.default.fetch(publicPortRequest(8080, '/'), env);
    expect(ordinary.status).toBe(200);
    expect(proxyHttp).toHaveBeenCalledTimes(1);
    expect(proxyHttp.mock.calls[0]?.[1]).toBe(9090);
  });

  it('falls back to the default reserved port when the configured port is malformed', async () => {
    const env = containerEnv({ CF_CONTAINER_VM_AGENT_PORT: 'not-a-port' });

    const reserved = await worker.default.fetch(publicPortRequest(8080), env);
    expect(reserved.status).toBe(403);
    expect(proxyHttp).not.toHaveBeenCalled();

    const ordinary = await worker.default.fetch(publicPortRequest(3000, '/'), env);
    expect(ordinary.status).toBe(200);
    expect(proxyHttp.mock.calls[0]?.[1]).toBe(8080);
  });

  it('applies the reserved port and relay marker to WebSocket upgrades', async () => {
    const upgrade = {
      upgrade: 'websocket',
      connection: 'Upgrade',
      cookie: 'sam_port_access=preview; vm_session_ws=scoped; app_session=app',
    };
    const base = `https://ws-${WORKSPACE_ID.toLowerCase()}`;

    const reserved = await worker.default.fetch(
      new Request(`${base}--8080.workspaces.example.com/`, { headers: upgrade }),
      containerEnv()
    );
    expect(reserved.status).toBe(403);
    expect(containerFetch).not.toHaveBeenCalled();

    const ordinary = await worker.default.fetch(
      new Request(`${base}--3000.workspaces.example.com/ws`, { headers: upgrade }),
      containerEnv()
    );
    expect(ordinary.status).toBe(200);
    expect(proxyHttp).not.toHaveBeenCalled();
    const [forwarded] = containerFetch.mock.calls[0] as [Request];
    expect(new URL(forwarded.url).pathname).toBe(`/workspaces/${WORKSPACE_ID}/ports/3000/ws`);
    expect(forwarded.headers.get('cookie')).toBe('app_session=app');
    expect(forwarded.headers.get('X-SAM-Proxied-Request')).toBe('1');
  });

  it('still proxies a dev-server port and marks the request as relayed', async () => {
    const response = await worker.default.fetch(
      publicPortRequest(3000, '/app?x=1'),
      containerEnv()
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('proxied');
    expect(proxyHttp).toHaveBeenCalledTimes(1);
    const [forwarded, port] = proxyHttp.mock.calls[0] as [Request, number];
    expect(port).toBe(8080);
    const url = new URL(forwarded.url);
    expect(url.host).toBe('localhost:8080');
    expect(url.pathname).toBe(`/workspaces/${WORKSPACE_ID}/ports/3000/app`);
    expect(url.searchParams.get('x')).toBe('1');
    expect(url.searchParams.get('token')).toBe('backend-port-token');
    expect(forwarded.headers.get('X-SAM-Proxied-Request')).toBe('1');
    expect(forwarded.headers.get('X-Forwarded-Host')).toBe(
      `ws-${WORKSPACE_ID.toLowerCase()}--3000.workspaces.example.com`
    );
  });

  it('marks non-port container routes as relayed too', async () => {
    mockVerifyWorkspaceConnectionToken.mockResolvedValue({
      workspace: WORKSPACE_ID,
      subject: 'user-1',
      sessionToken: 'token-session-1',
    });

    const response = await worker.default.fetch(
      new Request(
        `https://ws-${WORKSPACE_ID.toLowerCase()}.workspaces.example.com/git-credential?token=terminal-jwt`,
        { headers: { cookie: 'vm_session_ws=agent-session' } }
      ),
      containerEnv()
    );

    expect(response.status).toBe(200);
    const [forwarded] = proxyHttp.mock.calls[0] as [Request, number];
    expect(new URL(forwarded.url).pathname).toBe('/git-credential');
    expect(forwarded.headers.get('cookie')).toBe('vm_session_ws=agent-session');
    expect(forwarded.headers.get('X-SAM-Proxied-Request')).toBe('1');
  });

  // Rule 61: the Instant runtime gets the same narrowing as the VM path
  // (tests/workers/workspace-token-reach.test.ts covers the VM path end to end).
  it('hands an Instant container a re-signed token and none of the control-plane credentials', async () => {
    const verified = {
      workspace: WORKSPACE_ID,
      subject: 'user-1',
      sessionToken: 'token-session-1',
      expiresAtSeconds: Math.floor(Date.now() / 1000) + 600,
    };
    mockVerifyWorkspaceConnectionToken.mockResolvedValue(verified);

    const response = await worker.default.fetch(
      new Request(
        `https://ws-${WORKSPACE_ID.toLowerCase()}.workspaces.example.com/agent/ws?token=terminal-jwt&sessionId=s1`,
        {
          headers: {
            cookie:
              '__Secure-better-auth.session_token=cp; sam_port_access=port; vm_session_ws=agent-session; theme=dark',
            authorization: 'Bearer terminal-jwt',
          },
        }
      ),
      containerEnv()
    );

    expect(response.status).toBe(200);
    const [forwarded] = proxyHttp.mock.calls[0] as [Request, number];
    const url = new URL(forwarded.url);
    expect(url.searchParams.getAll('token')).toEqual(['node-connection-token']);
    expect(url.searchParams.get('sessionId')).toBe('s1');
    expect(mockSignWorkspaceConnectionTokenForNode).toHaveBeenCalledWith(
      verified,
      expect.anything()
    );
    expect(forwarded.headers.get('cookie')).toBe('vm_session_ws=agent-session; theme=dark');
    expect(forwarded.headers.get('authorization')).toBeNull();
  });

  it("keeps a port app's own Authorization header on an Instant port route", async () => {
    const response = await worker.default.fetch(
      new Request(`https://ws-${WORKSPACE_ID.toLowerCase()}--3000.workspaces.example.com/api`, {
        headers: { authorization: 'Bearer app-own-token' },
      }),
      containerEnv()
    );

    expect(response.status).toBe(200);
    const [forwarded] = proxyHttp.mock.calls[0] as [Request, number];
    expect(forwarded.headers.get('authorization')).toBe('Bearer app-own-token');
  });

  it.each([
    [null, 'current', 'current', null],
    ['project-1', 'current', 'current', 'FR'],
    ['project-1', 'old', 'current', null],
    ['project-1', null, 'current', null],
    ['project-1', 'old', '', null],
  ] as const)(
    'takes preview country only from the edge for project %s on agent %s with required version %s',
    async (projectId, version, required, expected) => {
      agentVersion = version;
      nodeRuntime = 'vm';
      workspaceResult!.projectId = projectId;
      const request = publicPortRequest(3000);
      request.headers.set('X-SAM-Preview-Country', 'XX');
      Object.defineProperty(request, 'cf', { value: { country: 'FR' } });
      const response = await worker.default.fetch(
        request,
        containerEnv({ VM_AGENT_REQUIRED_VERSION: required })
      );
      expect(response.status).toBe(200);
      expect(forwardedRequest('vm').headers.get('X-SAM-Preview-Country')).toEqual(expected);
    }
  );

  it('leaves VM runtime port routing unchanged for the same port number', async () => {
    nodeRuntime = 'vm';

    const response = await worker.default.fetch(publicPortRequest(8080, '/'), containerEnv());

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('vm proxied');
    expect(proxyHttp).not.toHaveBeenCalled();
    const fetchMock = vi.mocked(globalThis.fetch);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const input = fetchMock.mock.calls[0]?.[0];
    const target = new URL(input instanceof Request ? input.url : String(input));
    expect(target.host).toBe('node-1.vm.workspaces.example.com:8443');
    expect(target.pathname).toBe(`/workspaces/${WORKSPACE_ID}/ports/8080`);
  });
  it.each([
    ['vm', 'workspace'],
    ['vm', 'port'],
    ['cf-container', 'workspace'],
    ['cf-container', 'port'],
  ] as const)(
    '%s %s route: a signing failure answers 500 and forwards nothing',
    async (runtime, kind) => {
      nodeRuntime = runtime;
      mockVerifyWorkspaceConnectionToken.mockResolvedValue({
        workspace: WORKSPACE_ID,
        subject: 'user-1',
        sessionToken: 'token-session-1',
        expiresAtSeconds: Math.floor(Date.now() / 1000) + 600,
      });
      const failing =
        kind === 'port'
          ? mockSignWorkspaceConnectionToken
          : mockSignWorkspaceConnectionTokenForNode;
      failing.mockRejectedValueOnce(new Error('signing key unavailable'));
      const request =
        kind === 'port'
          ? publicPortRequest(3000, '/')
          : new Request(
              `https://ws-${WORKSPACE_ID.toLowerCase()}.workspaces.example.com/agent/ws?token=terminal-jwt`
            );

      const response = await worker.default.fetch(request, containerEnv());

      expect(response.status).toBe(500);
      expect(((await response.json()) as { error: string }).error).toBe('TOKEN_ERROR');
      expect(proxyHttp).not.toHaveBeenCalled();
      expect(globalThis.fetch).not.toHaveBeenCalled();
    }
  );
});
