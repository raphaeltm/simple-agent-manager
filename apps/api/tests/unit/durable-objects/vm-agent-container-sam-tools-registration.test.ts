/**
 * The Instant SAM tools interception chain, from the registered outbound handler through the
 * container Durable Object's own method to the Worker loopback, with only the platform pieces
 * faked: the namespace (`idFromString`/`get`), the object's storage and `ctx.exports.default`.
 *
 * The platform behaviour itself (interception firing, the container id the library passes) is
 * proven on staging; this pins SAM's side of the contract.
 */
import { describe, expect, it, vi } from 'vitest';

import { VmAgentContainer } from '../../../src/durable-objects/vm-agent-container-sam-tools';
import { SAM_TOOLS_AUTH_KEY } from '../../../src/durable-objects/vm-agent-container-sam-tools-forward';
import { SAM_TOOLS_INTERNAL_HOST } from '../../../src/services/sam-tools-internal-address';

const OWNER_SESSION = '01OWNERSESSIONAAAAAAAAAAAAA';
const TOKEN = 'sam-mcp-token-value-abc123';
const CONTAINER_ID = 'a'.repeat(64);

type OutboundHandler = (
  request: Request,
  env: unknown,
  ctx: { containerId: string; className: string }
) => Promise<Response>;

function registeredHandler(): OutboundHandler {
  const handlers = VmAgentContainer.outboundByHost as Record<string, unknown> | undefined;
  const handler = handlers?.[SAM_TOOLS_INTERNAL_HOST];
  if (typeof handler !== 'function') throw new Error('no handler registered for the internal host');
  return handler as OutboundHandler;
}

/** One container Durable Object: real `handleSamToolsOutbound`, fake platform context. */
function containerObject(recorded: { agentSessionId: string; token: string } | null) {
  const store = new Map<string, unknown>(recorded ? [[SAM_TOOLS_AUTH_KEY, [recorded]]] : []);
  const loopback = vi.fn(
    async (_request: Request) => new Response('{"result":{}}', { status: 200 })
  );
  const self = {
    ctx: {
      id: { toString: () => CONTAINER_ID, name: 'node-1' },
      storage: {
        get: async (key: string) => store.get(key),
        put: async (key: string, value: unknown) => void store.set(key, value),
      },
      exports: { default: { fetch: loopback } },
    },
    env: { BASE_DOMAIN: 'sammy.party' },
  };
  const handleSamToolsOutbound = (request: Request): Promise<Response> =>
    VmAgentContainer.prototype.handleSamToolsOutbound.call(self as never, request);
  return { handleSamToolsOutbound, loopback };
}

function envWith(object: { handleSamToolsOutbound: (r: Request) => Promise<Response> }) {
  const idFromString = vi.fn((id: string) => ({ id }));
  const get = vi.fn(() => object);
  return { env: { VM_AGENT_CONTAINER: { idFromString, get } }, idFromString, get };
}

function call(path: string): Request {
  return new Request(`http://${SAM_TOOLS_INTERNAL_HOST}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
  });
}

describe('Instant SAM tools interception chain', () => {
  it('registers exactly the internal host on the container class', () => {
    expect(Object.keys(VmAgentContainer.outboundByHost ?? {})).toEqual([SAM_TOOLS_INTERNAL_HOST]);
  });

  it('owner path: the handler reaches the object by the platform container id and forwards with the token', async () => {
    const object = containerObject({ agentSessionId: OWNER_SESSION, token: TOKEN });
    const { env, idFromString } = envWith(object);

    const res = await registeredHandler()(call(`/s/${OWNER_SESSION}/mcp`), env, {
      containerId: CONTAINER_ID,
      className: 'VmAgentContainer',
    });

    expect(res.status).toBe(200);
    expect(idFromString).toHaveBeenCalledWith(CONTAINER_ID);
    expect(object.loopback).toHaveBeenCalledTimes(1);
    const forwarded = object.loopback.mock.calls[0][0];
    expect(forwarded.url).toBe('https://api.sammy.party/mcp');
    expect(forwarded.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
  });

  it('attack: another chat’s session id is refused, logged by cause, and nothing is forwarded', async () => {
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const object = containerObject({ agentSessionId: OWNER_SESSION, token: TOKEN });
    const { env } = envWith(object);

    const res = await registeredHandler()(call('/s/01OTHERCHATSESSIONBBBBBBBBB/mcp'), env, {
      containerId: CONTAINER_ID,
      className: 'VmAgentContainer',
    });

    expect(res.status).toBe(404);
    expect(object.loopback).not.toHaveBeenCalled();
    const line = JSON.stringify(logged.mock.calls);
    expect(line).toContain('sam_tools.outbound_refused');
    expect(line).toContain('foreign_session');
    expect(line).not.toContain(TOKEN);
    logged.mockRestore();
  });

  it.each(['GET', 'DELETE'])('forwards a body-less %s of the MCP transport', async (method) => {
    const object = containerObject({ agentSessionId: OWNER_SESSION, token: TOKEN });
    const res = await registeredHandler()(
      new Request(`http://${SAM_TOOLS_INTERNAL_HOST}/s/${OWNER_SESSION}/mcp`, {
        method,
        headers: { accept: 'text/event-stream', 'mcp-session-id': 'mcp-1' },
      }),
      envWith(object).env,
      { containerId: CONTAINER_ID, className: 'VmAgentContainer' }
    );

    expect(res.status).toBe(200);
    const forwarded = object.loopback.mock.calls[0][0];
    expect(forwarded.method).toBe(method);
    expect(forwarded.body).toBeNull();
    expect(forwarded.headers.get('mcp-session-id')).toBe('mcp-1');
  });

  it('refuses an address with a malformed percent escape', async () => {
    const object = containerObject({ agentSessionId: OWNER_SESSION, token: TOKEN });
    const res = await registeredHandler()(call('/s/%E0%A4%A/mcp'), envWith(object).env, {
      containerId: CONTAINER_ID,
      className: 'VmAgentContainer',
    });

    expect(res.status).toBe(404);
    expect(object.loopback).not.toHaveBeenCalled();
  });

  it('fails closed when the container namespace binding is absent', async () => {
    const res = await registeredHandler()(
      call(`/s/${OWNER_SESSION}/mcp`),
      {},
      {
        containerId: CONTAINER_ID,
        className: 'VmAgentContainer',
      }
    );

    expect(res.status).toBe(404);
  });

  it('answers 503 once when the object cannot be reached', async () => {
    const handleSamToolsOutbound = vi.fn(async (_request: Request): Promise<Response> => {
      throw new Error('Durable Object reset');
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { env } = envWith({ handleSamToolsOutbound });

    const res = await registeredHandler()(call(`/s/${OWNER_SESSION}/mcp`), env, {
      containerId: CONTAINER_ID,
      className: 'VmAgentContainer',
    });

    expect(res.status).toBe(503);
    expect(handleSamToolsOutbound).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logged.mock.calls)).toContain('sam_tools.outbound_object_failed');
    logged.mockRestore();
  });

  it('fails closed when the object has no token recorded', async () => {
    const object = containerObject(null);
    const { env } = envWith(object);

    const res = await registeredHandler()(call(`/s/${OWNER_SESSION}/mcp`), env, {
      containerId: CONTAINER_ID,
      className: 'VmAgentContainer',
    });

    expect(res.status).toBe(404);
    expect(object.loopback).not.toHaveBeenCalled();
  });
});
