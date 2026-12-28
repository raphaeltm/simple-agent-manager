/**
 * Browser traffic for workspace subdomains (`ws-{id}.*` and `ws-{id}--{port}.*`): authenticate
 * (session, workspace connection token, port-access cookie/token, public-port setting), authorize against
 * D1, then proxy to the node's vm-agent or the Instant container. Moved verbatim out of
 * `index.ts` (rule 18); `index.ts` mounts it with `app.use('*', workspaceSubdomainProxy)` at
 * the same position in the middleware chain.
 */
import type { WorkspaceStatus } from '@simple-agent-manager/shared';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import type { Context, Next } from 'hono';

import { createAuth } from '../auth';
import * as schema from '../db/schema';
import type { Env } from '../env';
import { log, serializeError } from '../lib/logger';
import { stripNodeRequestCredentials } from '../lib/preview-cookies';
import {
  dropPortHostSetCookies,
  scopeWorkspaceSessionCookies,
} from '../lib/workspace-session-cookies';
import { parseWorkspaceSubdomain } from '../lib/workspace-subdomain';
import { isPastHardExpiry } from '../services/agent-sign-in/session-cap';
import {
  verifyWorkspaceConnectionToken,
  type WorkspaceConnectionTokenPayload,
} from '../services/jwt';
import { getNodeBackendBaseUrl } from '../services/node-agent-readiness';
import {
  type NodeAgentRoute,
  NodeAgentRouteError,
  resolveNodeAgentRoute,
} from '../services/node-agent-route';
import {
  gatewayDecisionResponse,
  gatewayUnsupportedRuntimeResponse,
  isGatewayAuthorizationRequest,
} from '../services/node-websocket-gateway';
import { assertSessionUserApproved } from '../services/signup-approval';
import { recordNodeRoutingMetric } from '../services/telemetry';
import { isSecondFactorPending } from '../services/two-factor/session-state';
import {
  fetchVmAgentContainer,
  getVmAgentContainerConfig,
  SAM_PROXIED_REQUEST_HEADER,
} from '../services/vm-agent-container';
import { assertWorkspaceConnectionTokenSessionLive } from '../services/workspace-connection-token-liveness';
import { refuseNodeRedirect } from './workspace-node-redirect';
import { setNodeConnectionToken } from './workspace-node-token';
import { resolveWorkspacePortAccess } from './workspace-port-access';
import {
  isExpectedWorkspacePortsUpstreamUnavailable,
  isWorkspacePortsListRequest,
  workspacePortsReadinessPayload,
  workspacePortsStateForStatus,
} from './workspaces/ports-readiness';

// Proxy requests for workspace subdomains (ws-{id}.*) to the VM agent.
// The wildcard DNS *.{domain} routes through this Worker, so we must proxy
// workspace requests to the actual VM running the agent on the configured port.
// vm-{id} DNS records are orange-clouded; CF edge terminates TLS and re-encrypts
// to the VM agent's Origin CA cert. This handles both HTTP and WebSocket requests.
export async function workspaceSubdomainProxy(
  c: Context<{ Bindings: Env }>,
  next: Next
): Promise<Response | void> {
  const url = new URL(c.req.url);
  const hostname = url.hostname;
  const baseDomain = c.env?.BASE_DOMAIN || '';

  // Parse workspace ID and optional port from subdomain.
  const parsed = parseWorkspaceSubdomain(hostname, baseDomain);
  if (!parsed) {
    await next();
    return;
  }
  if ('error' in parsed) {
    log.info('ws_proxy_invalid_subdomain', { hostname, reason: parsed.error });
    return c.json({ error: 'INVALID_WORKSPACE', message: 'Invalid workspace subdomain' }, 400);
  }
  const { workspaceId, targetPort } = parsed;

  const response = await routeWorkspaceSubdomain(c, url, workspaceId, targetPort, baseDomain);
  // A workspace host scopes the agent's session cookies on every response it returns, including
  // the Worker's own early 401/404/503 answers and refused redirects, so a legacy domain-wide
  // cookie the browser sent is cleared on its next workspace-host response. Port hosts filter
  // proxied responses themselves (the port-access redirect must keep its cookie), and a gateway
  // decision answers the self-host Caddy, not the browser.
  if (targetPort !== null || isGatewayAuthorizationRequest(c.req.raw)) return response;
  return scopeWorkspaceSessionCookies(response, c.req.raw.headers, baseDomain);
}

function annotatePreview(headers: Headers, isProjectPreview: boolean, country: unknown) {
  headers.delete('x-sam-preview-country');
  if (!isProjectPreview) return;
  headers.set(
    'X-SAM-Preview-Country',
    typeof country === 'string' && /^[A-Z]{2}$/.test(country) ? country : 'Unknown'
  );
}

async function routeWorkspaceSubdomain(
  c: Context<{ Bindings: Env }>,
  url: URL,
  workspaceId: string,
  targetPort: number | null,
  baseDomain: string
): Promise<Response> {
  const hostname = url.hostname;

  // Deny removed human-terminal routes here as well as on new agents. Busy older
  // agents keep their chat/boot-log connections during rollout, but no browser
  // request may reach their retained terminal handlers. Preview app paths are unrelated.
  let agentPath: string;
  try {
    agentPath = decodeURIComponent(url.pathname);
  } catch {
    return c.json({ error: 'BAD_REQUEST', message: 'Invalid workspace path' }, 400);
  }
  if (targetPort === null && /^(?:\/workspaces\/[^/]+)?\/terminal(?:\/|$)/.test(agentPath)) {
    return c.json({ error: 'NOT_FOUND', message: 'Terminal access has been removed' }, 404);
  }

  // --- Port-access authentication (cookie + token handshake) ---
  // For port-specific subdomains (ws-{id}--{port}), check the port-access cookie
  // and ?port_token= query param BEFORE the normal session/workspace-connection-token paths.
  // This is necessary because BetterAuth cookies are scoped to api.{BASE_DOMAIN}
  // and are NOT sent to ws-{id}--{port}.{BASE_DOMAIN} subdomains.
  let userId: string | null = null;
  // The connection token this Worker verified, re-signed without its session claim for the node.
  let verifiedConnectionToken: WorkspaceConnectionTokenPayload | null = null;
  let portAccessRedirect: Response | null = null;
  let publicPortAccess = false;

  if (targetPort !== null) {
    const access = await resolveWorkspacePortAccess(c, url, workspaceId, targetPort);
    if (access instanceof Response) return access;
    ({ userId, portAccessRedirect, publicPortAccess } = access);
    // The 302 is returned after the D1 ownership check below passes.
  }

  // --- Standard session/workspace-connection-token authentication (non-port or fallback) ---
  if (!userId) {
    const auth = await createAuth(c.env);
    const session = await auth.api.getSession({
      headers: c.req.raw.headers,
      query: { disableCookieCache: true },
    });
    // An agent sign-in session past its hard expiry is no session (agent-sign-in/session-cap.ts).
    // A session still waiting for its second factor is not signed in (services/two-factor/).
    if (
      session?.user &&
      !isPastHardExpiry(session.session) &&
      !isSecondFactorPending(session.user, session.session)
    ) {
      await assertSessionUserApproved(c.env, session.user);
      userId = session.user.id;
    }
  }

  if (!userId) {
    const token = url.searchParams.get('token');
    if (!token) {
      return c.json({ error: 'UNAUTHORIZED', message: 'Authentication required' }, 401);
    }

    try {
      const payload = await verifyWorkspaceConnectionToken(token, c.env);
      if (payload.workspace !== workspaceId || payload.subject === 'port-proxy') {
        return c.json({ error: 'UNAUTHORIZED', message: 'Invalid workspace token' }, 401);
      }
      await assertWorkspaceConnectionTokenSessionLive(c.env, payload);
      userId = payload.subject;
      verifiedConnectionToken = payload;
    } catch (err) {
      log.warn('ws_proxy_terminal_token_rejected', {
        workspaceId,
        ...serializeError(err),
      });
      return c.json({ error: 'UNAUTHORIZED', message: 'Invalid workspace token' }, 401);
    }
  }

  // Look up workspace routing metadata from D1.
  const db = drizzle(c.env.DATABASE, { schema });
  const workspace = await db
    .select({
      nodeId: schema.workspaces.nodeId,
      status: schema.workspaces.status,
      projectId: schema.workspaces.projectId,
    })
    .from(schema.workspaces)
    .where(and(eq(schema.workspaces.id, workspaceId), eq(schema.workspaces.userId, userId)))
    .get();

  const portsListRequest = isWorkspacePortsListRequest(c.req.raw.method, url.pathname, workspaceId);
  if (!workspace) {
    if (portsListRequest) {
      return c.json(workspacePortsReadinessPayload('gone', null, 'Workspace not found', false));
    }
    return c.json({ error: 'NOT_FOUND', message: 'Workspace not found' }, 404);
  }

  const workspaceStatus = workspace.status as WorkspaceStatus;
  // One node read, as before; `transport` routes a build-extension node (self-host tunnel).
  const nodeRow = workspace.nodeId
    ? await db
        .select({
          runtime: schema.nodes.runtime,
          agentVersion: schema.nodes.agentVersion,
          transport: schema.nodes.transport,
        })
        .from(schema.nodes)
        .where(eq(schema.nodes.id, workspace.nodeId))
        .get()
    : undefined;
  const nodeRuntime = nodeRow?.runtime ?? 'vm';
  const gatewayRequest = isGatewayAuthorizationRequest(c.req.raw);

  if (workspaceStatus !== 'running' && workspaceStatus !== 'recovery') {
    // Allow boot-log WebSocket during creation for real-time streaming
    if (workspaceStatus === 'creating' && url.pathname === '/boot-log/ws') {
      // Fall through to proxy
    } else if (portsListRequest) {
      const state = workspacePortsStateForStatus(workspaceStatus);
      return c.json(
        workspacePortsReadinessPayload(
          state,
          workspaceStatus,
          `Workspace is ${workspaceStatus}`,
          state === 'not_ready'
        )
      );
    } else {
      return c.json({ error: 'NOT_READY', message: `Workspace is ${workspaceStatus}` }, 503);
    }
  }

  // 5b continued: Return the 302 redirect now that ownership is verified.
  // This ensures the cookie is only set after the D1 ownership check passes.
  if (portAccessRedirect) {
    return portAccessRedirect;
  }

  if (nodeRuntime === 'cf-container') {
    if (gatewayRequest) return gatewayUnsupportedRuntimeResponse();
    const containerConfig = getVmAgentContainerConfig(c.env);
    if (!containerConfig.enabled) {
      return c.json(
        { error: 'CF_CONTAINER_DISABLED', message: 'Container workspace runtime is disabled' },
        503
      );
    }
    if (!c.env.VM_AGENT_CONTAINER) {
      return c.json(
        { error: 'CF_CONTAINER_UNAVAILABLE', message: 'VM agent container binding is unavailable' },
        503
      );
    }

    const containerId = workspace.nodeId || workspaceId;
    const vmAgentPort = containerConfig.vmAgentPort;
    // The container shares one network namespace with its vm-agent, so the agent's
    // own port is never a workspace port (the vm-agent refuses it too). VM routes
    // target the workspace container's bridge IP, where the host agent does not listen.
    if (targetPort === vmAgentPort) {
      log.warn('ws_proxy_cf_container_reserved_port', {
        workspaceId,
        targetPort,
        action: 'rejected',
      });
      const message = `Port ${targetPort} is reserved for the SAM workspace agent and cannot be proxied`;
      return c.json({ error: 'PORT_RESERVED', message }, 403);
    }
    const containerUrl = new URL(`http://localhost:${vmAgentPort}`);
    containerUrl.pathname = url.pathname;
    containerUrl.search = url.search;

    if (targetPort !== null) {
      const subPath = url.pathname === '/' ? '' : url.pathname;
      containerUrl.pathname = `/workspaces/${workspaceId}/ports/${targetPort}${subPath}`;
    }
    const tokenInput = { workspaceId, targetPort, userId, verifiedToken: verifiedConnectionToken };
    if (!(await setNodeConnectionToken(c.env, containerUrl, tokenInput))) {
      return nodeTokenErrorResponse(c, targetPort);
    }

    const headers = new Headers(c.req.raw.headers);
    stripNodeRequestCredentials(headers, targetPort);
    headers.delete('x-sam-preview-country');
    headers.delete('x-sam-node-id');
    headers.delete('x-sam-workspace-id');
    headers.delete('x-forwarded-host');
    headers.set('X-SAM-Node-Id', workspace.nodeId || workspaceId);
    headers.set('X-SAM-Workspace-Id', workspaceId);
    headers.set('X-Forwarded-Host', hostname);
    headers.set('X-Forwarded-Proto', 'https');
    // Marks the request as relayed so the vm-agent never grants peer-address
    // (loopback) trust to it; see packages/vm-agent/internal/server/proxy_guard.go.
    headers.set(SAM_PROXIED_REQUEST_HEADER, '1');

    log.info('ws_proxy_cf_container_route', {
      workspaceId,
      nodeId: containerId,
      containerId,
      vmAgentPort,
      targetPort,
      publicPortAccess,
      method: c.req.raw.method,
      path: url.pathname,
    });
    recordNodeRoutingMetric(
      {
        metric: 'ws_proxy_route',
        nodeId: containerId,
        workspaceId,
      },
      c.env
    );

    const containerRequest = new Request(containerUrl.toString(), {
      redirect: 'manual',
      method: c.req.raw.method,
      headers,
      body: c.req.raw.body,
      // @ts-expect-error — Cloudflare Workers support duplex for streaming request bodies
      duplex: c.req.raw.body ? 'half' : undefined,
    });
    let response: Response;
    try {
      response = await fetchVmAgentContainer(c.env, containerId, containerRequest, vmAgentPort);
    } catch (err) {
      if (portsListRequest) {
        return c.json(
          workspacePortsReadinessPayload(
            'not_ready',
            workspaceStatus,
            'Workspace ports are not ready',
            true,
            { runtime: 'cf-container', reason: 'fetch_exception' }
          ),
          202
        );
      }
      throw err;
    }

    if (portsListRequest && isExpectedWorkspacePortsUpstreamUnavailable(response.status)) {
      return c.json(
        workspacePortsReadinessPayload(
          'not_ready',
          workspaceStatus,
          'Workspace ports are not ready',
          true,
          { runtime: 'cf-container', upstreamStatus: response.status }
        ),
        202
      );
    }

    const redirectFailure = refuseNodeRedirect(response, targetPort, containerUrl);
    if (redirectFailure) return redirectFailure;

    // Port hosts drop every app Set-Cookie; the caller scopes workspace-host responses.
    return targetPort === null ? response : dropPortHostSetCookies(response);
  }

  // Proxy to the VM agent via its proxied (orange-clouded) backend hostname.
  // The explicit scriptless *.vm route prevents recursion through this Worker.
  // Its DNS record selects legacy public-IP or Cloudflare Tunnel transport; a node on a
  // build-extension transport (self-host reverse tunnel) is routed by `resolveNodeAgentRoute`.
  const routedNodeId = (workspace.nodeId || workspaceId).toLowerCase();
  const backendHostname = `${routedNodeId}.vm.${baseDomain}`;
  log.info('ws_proxy_route', {
    workspaceId,
    nodeId: workspace.nodeId || workspaceId,
    backendHostname,
    targetPort,
    publicPortAccess,
    method: c.req.raw.method,
    path: url.pathname,
  });
  recordNodeRoutingMetric(
    {
      metric: 'ws_proxy_route',
      nodeId: workspace.nodeId || workspaceId,
      workspaceId,
    },
    c.env
  );
  let nodeRoute: NodeAgentRoute;
  try {
    nodeRoute = await resolveNodeAgentRoute(c.env, workspace.nodeId || workspaceId, nodeRow);
  } catch (err) {
    // A tunnel-only node without a current lease: unreachable, never the public hostname.
    if (!(err instanceof NodeAgentRouteError)) throw err;
    log.warn('ws_proxy_node_unroutable', {
      workspaceId,
      nodeId: workspace.nodeId,
      action: 'rejected',
    });
    return c.json({ error: 'NODE_UNREACHABLE', message: 'Node is not reachable' }, 503);
  }
  const vmUrl = new URL(
    nodeRoute.kind === 'container' ? getNodeBackendBaseUrl(routedNodeId, c.env) : nodeRoute.origin
  );
  vmUrl.pathname = url.pathname;
  vmUrl.search = url.search;

  // Route port-specific requests to the VM agent's port proxy endpoint.
  // ws-{id}--3000.example.com/foo → {backend}/workspaces/{id}/ports/3000/foo
  if (targetPort !== null) {
    const subPath = url.pathname === '/' ? '' : url.pathname;
    vmUrl.pathname = `/workspaces/${workspaceId}/ports/${targetPort}${subPath}`;
  }
  // The node gets a token minted here, never the browser's own (`workspace-node-token.ts`).
  const tokenInput = { workspaceId, targetPort, userId, verifiedToken: verifiedConnectionToken };
  if (!(await setNodeConnectionToken(c.env, vmUrl, tokenInput))) {
    return nodeTokenErrorResponse(c, targetPort);
  }

  // Strip client-supplied routing headers and inject trusted routing context.
  const headers = new Headers(c.req.raw.headers);
  stripNodeRequestCredentials(headers, targetPort);
  headers.delete('x-sam-node-id');
  headers.delete('x-sam-workspace-id');
  headers.delete('x-forwarded-host');
  // The self-host gateway secret authenticates Caddy/frps to the API; it never goes to a node.
  headers.delete('x-sam-gateway-secret');
  // Only the matching release is known to consume and strip the annotation.
  // Never send it through a legacy proxy during a rolling upgrade.
  const release = c.env.VM_AGENT_REQUIRED_VERSION?.trim();
  annotatePreview(
    headers,
    targetPort !== null &&
      Boolean(workspace.projectId) &&
      !!release &&
      nodeRow?.agentVersion === release,
    c.req.raw.cf?.country
  );
  headers.set('X-SAM-Node-Id', workspace.nodeId || workspaceId);
  headers.set('X-SAM-Workspace-Id', workspaceId);

  // Preserve the original client-facing hostname (e.g., ws-abc123--3000.example.com)
  // so the VM agent can forward it to container services. The fetch() to the VM agent
  // rewrites the Host header to the VM hostname for Cloudflare edge routing, losing
  // the original. X-Forwarded-Proto is always https since clients connect via CF edge.
  headers.set('X-Forwarded-Host', hostname);
  headers.set('X-Forwarded-Proto', 'https');

  // Self-hosted WebSocket gateway: same auth and headers above; the box's Caddy carries it.
  if (gatewayRequest) return gatewayDecisionResponse(c.req.raw, nodeRoute, { url: vmUrl, headers });

  let response: Response;
  try {
    // eslint-disable-next-line sam/no-unguarded-outbound-fetch -- SAM builds the node URL from its routing metadata; node redirects are never followed
    response = await fetch(vmUrl.toString(), {
      redirect: 'manual',
      method: c.req.raw.method,
      headers,
      body: c.req.raw.body,
      // @ts-expect-error — Cloudflare Workers support duplex for streaming request bodies
      duplex: c.req.raw.body ? 'half' : undefined,
    });
  } catch (err) {
    if (portsListRequest) {
      return c.json(
        workspacePortsReadinessPayload(
          'not_ready',
          workspaceStatus,
          'Workspace ports are not ready',
          true,
          { runtime: 'vm', reason: 'fetch_exception' }
        ),
        202
      );
    }
    throw err;
  }

  if (portsListRequest && isExpectedWorkspacePortsUpstreamUnavailable(response.status)) {
    return c.json(
      workspacePortsReadinessPayload(
        'not_ready',
        workspaceStatus,
        'Workspace ports are not ready',
        true,
        { runtime: 'vm', upstreamStatus: response.status }
      ),
      202
    );
  }

  const redirectFailure = refuseNodeRedirect(response, targetPort, vmUrl);
  if (redirectFailure) return redirectFailure;

  // Port hosts drop every app Set-Cookie; the caller scopes workspace-host responses.
  return targetPort === null ? response : dropPortHostSetCookies(response);
}

function nodeTokenErrorResponse(c: Context<{ Bindings: Env }>, targetPort: number | null) {
  const message =
    targetPort !== null
      ? 'Failed to generate port proxy token'
      : 'Failed to forward workspace token';
  return c.json({ error: 'TOKEN_ERROR', message }, 500);
}
