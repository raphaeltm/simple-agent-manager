import { vi } from 'vitest';

import { VmAgentContainer } from '../../src/durable-objects/vm-agent-container-sam-tools';
import { SAM_TOOLS_INTERNAL_HOST } from '../../src/services/sam-tools-internal-address';

type OutboundHandler = (
  request: Request,
  env: unknown,
  ctx: { containerId: string; className: string }
) => Promise<Response>;

/**
 * One container Durable Object per node id, each with its own storage and the class's real SAM
 * tools methods, plus the handler registered for the internal host. A test can therefore record a
 * token through a producer and then make the container's call with the address that producer sent.
 * Only the namespace, the storage and the Worker loopback are faked.
 */
export function createSamToolsContainers(baseDomain: string) {
  const loopback = vi.fn(async (_request: Request) => new Response('{"result":{}}'));
  const { recordSamToolsAuth, holdsSamToolsAuth, handleSamToolsOutbound } =
    VmAgentContainer.prototype;

  function create(nodeId: string) {
    const store = new Map<string, unknown>();
    const storage = {
      get: async (key: string) => store.get(key),
      put: async (key: string, value: unknown) => void store.set(key, value),
      transaction: async <T>(closure: (txn: unknown) => Promise<T>) => closure(storage),
    };
    const self = {
      ctx: {
        id: { toString: () => `container-of-${nodeId}`, name: nodeId },
        storage,
        exports: { default: { fetch: loopback } },
      },
      env: { BASE_DOMAIN: baseDomain },
    } as never;
    return {
      recordSamToolsAuth: vi.fn((agentSessionId: string, token: string) =>
        recordSamToolsAuth.call(self, agentSessionId, token)
      ),
      holdsSamToolsAuth: vi.fn(() => holdsSamToolsAuth.call(self)),
      handleSamToolsOutbound: (request: Request) => handleSamToolsOutbound.call(self, request),
    };
  }

  const containers = new Map<string, ReturnType<typeof create>>();
  const of = (nodeId: string) => {
    const existing = containers.get(nodeId);
    if (existing) return existing;
    const created = create(nodeId);
    containers.set(nodeId, created);
    return created;
  };

  /** A tools call made inside the node's container, through the registered interception. */
  const callFrom = (nodeId: string, url: string): Promise<Response> => {
    const handler = (VmAgentContainer.outboundByHost as Record<string, unknown> | undefined)?.[
      SAM_TOOLS_INTERNAL_HOST
    ] as OutboundHandler;
    return handler(
      new Request(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
      }),
      {
        VM_AGENT_CONTAINER: {
          idFromString: (id: string) => id,
          get: (id: string) => of(id.replace('container-of-', '')),
        },
      },
      { containerId: `container-of-${nodeId}`, className: 'VmAgentContainer' }
    );
  };

  return { of, callFrom, loopback };
}
