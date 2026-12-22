import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { classifyFailure } from '@simple-agent-manager/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Exercise the installed SDK, substituting only the platform container primitive.
vi.mock('@cloudflare/containers', async () => ({
  ...(await import('../../../node_modules/@cloudflare/containers/dist/index.js')),
}));
import { VmAgentContainer } from '../../../src/durable-objects/vm-agent-container';
import type { Env } from '../../../src/env';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));
function fixture(recover: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'bootstrap-sdk-'));
  roots.push(root);
  const bin = join(root, 'vm-agent');
  const version = join(root, 'version.json');
  writeFileSync(bin, '#!/bin/sh\nexit 0\n');
  chmodSync(bin, 0o755);
  writeFileSync(version, '{}');
  const values = new Map<string, unknown>();
  let monitor = new Promise<void>(() => {});
  const statuses: number[] = [];
  const physical = {
    running: false,
    start: vi.fn(() => {
      const result = spawnSync('sh', ['container-entrypoints/vm-agent-bootstrap.sh'], {
        env: {
          ...process.env,
          CONTROL_PLANE_URL: 'https://api.example.com',
          VM_AGENT_BIN: bin,
          VM_AGENT_VERSION_FILE: recover && statuses.length > 0 ? version : join(root, 'missing'),
          VM_AGENT_STATE_DIR: join(root, 'state'),
          WORKSPACE_DIR: join(root, 'workspace'),
        },
        encoding: 'utf8',
      });
      statuses.push(result.status!);
      if (result.status === 0) {
        physical.running = true;
        monitor = new Promise<void>(() => {});
      } else {
        expect(JSON.parse(result.stderr).reason).toBe('baked_artifact_missing');
        monitor = Promise.reject(
          new Error(`Container exited with unexpected exit code: ${result.status}`)
        );
        void monitor.catch(() => {});
      }
    }),
    monitor: () => monitor,
    getTcpPort: () => ({
      fetch: async () => {
        if (!physical.running) throw new Error('container is not listening');
        return new Response('ok');
      },
    }),
  };
  const boot: Promise<unknown>[] = [];
  const ctx = {
    id: { toString: () => 'same-container' },
    exports: { ContainerProxy: () => ({ fetch: vi.fn() }) },
    container: physical,
    blockConcurrencyWhile: (fn: () => Promise<unknown>) => {
      const p = fn();
      boot.push(p);
      return p;
    },
    storage: {
      sql: { exec: () => [] },
      kv: { get: (k: string) => values.get(k), put: (k: string, v: unknown) => values.set(k, v) },
      get: async (k: string) => values.get(k),
      put: async (k: string, v: unknown) => {
        values.set(k, v);
      },
      delete: async (k: string) => values.delete(k),
      setAlarm: vi.fn(async () => {}),
      sync: vi.fn(async () => {}),
    },
  };
  const instance = new VmAgentContainer(
    ctx as unknown as DurableObjectState<Record<string, never>>,
    {} as Env
  );
  const launch = async () => {
    await Promise.all(boot.splice(0));
    return instance.launch(
      {
        nodeId: 'n',
        workspaceId: 'w',
        projectId: 'p',
        chatSessionId: 's',
        repository: 'owner/repo',
        branch: 'main',
        workspaceDir: '/workspaces/repo',
        controlPlaneUrl: 'https://api.example.com',
        vmAgentPort: 8080,
      },
      { nodeCallbackToken: 'private' }
    );
  };
  return { launch, physical, statuses, values };
}
describe('bootstrap shell → platform exit → installed SDK → launch outcome', () => {
  it('restarts the same stopped container once before accepting its ready port', async () => {
    const f = fixture(true);
    await f.launch();
    expect(f.statuses).toEqual([78, 0]);
    expect(f.physical.start).toHaveBeenCalledTimes(2);
    expect(f.values.get('lifecycleStatus')).toBe('running');
  });
  it('surfaces the bootstrap reason after two actual shell failures', async () => {
    const f = fixture(false);
    const error = await f.launch().catch((err: Error) => err);
    expect(error).toBeInstanceOf(Error);
    expect(classifyFailure((error as Error).message)).toMatchObject({
      code: 'provisioning', label: 'Instant startup failed',
      explanation: expect.stringContaining('baked_artifact_missing'),
    });
    expect(f.statuses).toEqual([78, 78]);
    expect(f.values.get('lifecycleStatus')).toBe('error');
  });
});
