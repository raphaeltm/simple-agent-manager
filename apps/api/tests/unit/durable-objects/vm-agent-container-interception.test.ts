/**
 * The class the Worker exports asks the runtime to intercept the internal SAM tools address, both
 * when its object is rebuilt around a running container (a deploy, an eviction) and before a new
 * container starts. Uses the installed SDK: the API suite otherwise aliases it to a light stub.
 */
import { expect, it, vi } from 'vitest';

vi.mock(
  '@cloudflare/containers',
  () => import('../../../node_modules/@cloudflare/containers/dist/lib/container.js')
);

import { VmAgentContainer } from '../../../src/durable-objects/vm-agent-container-sam-tools';
import type { Env } from '../../../src/env';
import { SAM_TOOLS_INTERNAL_HOST } from '../../../src/services/sam-tools-internal-address';

const CONTAINER_ID = 'container-object-1';

/** An object around a container; `calls` lists what the runtime was asked, in order. */
function construct(running: boolean) {
  const calls: string[] = [];
  const kv = new Map<string, unknown>();
  const boot: Promise<unknown>[] = [];
  const fetcher = { fetch: vi.fn() };
  const proxy = vi.fn((_options: { props: { containerId: string } }) => fetcher);
  const container = {
    running,
    start: () => {
      calls.push('start');
      container.running = true;
    },
    monitor: () => new Promise(() => {}),
    getTcpPort: () => ({ fetch: async () => new Response('ok') }),
    interceptOutboundHttp: async (host: string, target: unknown) => {
      expect(target).toBe(fetcher);
      calls.push(`intercept ${host}`);
    },
    interceptOutboundHttps: async (host: string) => void calls.push(`https ${host}`),
    interceptAllOutboundHttp: async () => void calls.push('all'),
  };
  const ctx = {
    id: { toString: () => CONTAINER_ID },
    exports: { ContainerProxy: proxy },
    blockConcurrencyWhile: (fn: () => Promise<unknown>) => {
      const done = fn();
      boot.push(done);
      return done;
    },
    waitUntil: () => {},
    storage: {
      sql: { exec: () => [] },
      kv: {
        get: (key: string) => kv.get(key),
        put: (key: string, value: unknown) => kv.set(key, value),
      },
      get: async (key: string) => kv.get(key),
      put: async (key: string, value: unknown) => void kv.set(key, value),
      delete: async (key: string) => kv.delete(key),
      setAlarm: async () => {},
      sync: async () => {},
    },
    container,
  };
  const instance = new VmAgentContainer(ctx as unknown as DurableObjectState<object>, {} as Env);
  return { instance, calls, proxy, booted: () => Promise.all(boot) };
}

it('intercepts the address again when the object is rebuilt around a running container', async () => {
  const { instance, calls, proxy, booted } = construct(true);
  await booted();
  await instance.applyOutboundInterceptionPromise;

  expect(calls).toEqual([`intercept ${SAM_TOOLS_INTERNAL_HOST}`]);
  // The library finds the handler by class name, and the handler the chat's object by this id.
  expect(proxy).toHaveBeenCalledExactlyOnceWith({
    props: expect.objectContaining({ className: 'VmAgentContainer', containerId: CONTAINER_ID }),
  });
});

it('intercepts the address before a new container starts', async () => {
  const { instance, calls, booted } = construct(false);
  await booted();
  expect(calls).toEqual([]);
  await instance.start();

  expect(calls).toContain('start');
  expect(calls[0]).toBe(`intercept ${SAM_TOOLS_INTERNAL_HOST}`);
});
