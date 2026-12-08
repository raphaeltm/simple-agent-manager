import { EventEmitter } from 'node:events';
import * as net from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { BOX_LISTEN_ADDRESSES, BOX_RESERVED_PORTS } from './box-settings';
import { caddyBoxEnv } from './live/harness';

vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal<typeof net>();
  return { ...actual, createServer: vi.fn(actual.createServer) };
});

afterEach(() => vi.mocked(net.createServer).mockReset());

/** Model a kernel that always returns its lowest currently available port. */
function reuseReleasedPorts(failAt?: number) {
  const held = new Set<number>();
  const allocated: number[] = [];
  let closed = 0;
  let created = 0;
  vi.mocked(net.createServer).mockImplementation(() => {
    const server = new EventEmitter();
    const index = created++;
    let port = 0;
    return Object.assign(server, {
      listen: (_port: number, _host: string, ready: () => void) => {
        if (index === failAt) {
          server.emit('error', new Error('forced allocation failure'));
          return;
        }
        port = 40000;
        while (held.has(port)) port++;
        held.add(port);
        allocated.push(port);
        ready();
      },
      address: () => ({ port }),
      close: (done: () => void) => {
        closed++;
        held.delete(port);
        done();
      },
    }) as unknown as net.Server;
  });
  return { held, allocated, closed: () => closed };
}

describe('live Caddy port allocation', () => {
  it('keeps box ports distinct when released ports are immediately reissued', async () => {
    const model = reuseReleasedPorts();
    const env = await caddyBoxEnv();
    const ports = Object.keys(BOX_RESERVED_PORTS).map((name) => {
      expect(env[name].startsWith(':'), name).toBe(BOX_LISTEN_ADDRESSES.includes(name));
      return Number(env[name].split(':').at(-1));
    });
    expect(model.allocated).toHaveLength(Object.keys(BOX_RESERVED_PORTS).length);
    expect(new Set(ports).size).toBe(ports.length);
    expect(env.HTTP_PORT).not.toBe(env.HTTPS_PORT);
    expect(model.held.size).toBe(0);
    expect(model.closed()).toBe(ports.length);
  });

  it('releases earlier reservations when a later listen fails', async () => {
    const model = reuseReleasedPorts(1);
    await expect(caddyBoxEnv()).rejects.toThrow('forced allocation failure');
    expect(model.allocated).toHaveLength(1);
    expect(model.held.size).toBe(0);
    expect(model.closed()).toBe(2);
  });

  it('allocates distinct real socket ports and releases every reservation', async () => {
    const actual = await vi.importActual<typeof net>('node:net');
    vi.mocked(net.createServer).mockImplementation(actual.createServer);
    const env = await caddyBoxEnv();
    const ports = Object.keys(BOX_RESERVED_PORTS).map((name) =>
      Number(env[name].split(':').at(-1))
    );
    expect(new Set(ports).size).toBe(ports.length);
    const servers: net.Server[] = [];
    try {
      for (const port of ports) {
        const server = actual.createServer();
        servers.push(server);
        await new Promise<void>((done, fail) => {
          server.once('error', fail);
          server.listen(port, '127.0.0.1', done);
        });
      }
      expect(servers.every((server) => server.listening)).toBe(true);
    } finally {
      await Promise.all(
        servers.map((server) => new Promise<void>((done) => server.close(() => done())))
      );
    }
  });
});
