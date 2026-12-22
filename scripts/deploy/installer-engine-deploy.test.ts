import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineRunner, InstallerEngineConfig } from './installer-engine-contract';
import { deployEngineApi } from './installer-engine-deploy';

const roots: string[] = [];
afterEach(() => {
  roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
  vi.useRealTimers();
});
function fixture(fresh = false) {
  const root = mkdtempSync(join(tmpdir(), 'engine-rollout-'));
  roots.push(root);
  mkdirSync(join(root, 'apps/api'), { recursive: true });
  writeFileSync(
    join(root, 'apps/api/wrangler.toml'),
    '[[containers]]\nclass_name="VmAgentContainer"\n'
  );
  let deployed = false;
  let completed = false;
  const calls: string[] = [];
  const runner: EngineRunner = {
    run: vi.fn(async () => {
      calls.push('deploy');
      deployed = true;
      return '';
    }),
    request: vi.fn(async (url) => {
      calls.push(deployed ? 'read-after' : 'read-before');
      if (url.endsWith('/applications'))
        return Response.json({
          success: true,
          result:
            fresh && !deployed
              ? []
              : [
                  {
                    id: 'app',
                    name: 'sam-api-staging-vmagentcontainer-staging',
                    version: deployed ? 2 : 1,
                  },
                ],
        });
      return Response.json({
        success: true,
        result: fresh
          ? []
          : [
              {
                id: deployed ? 'new' : 'old',
                target_version: deployed ? 2 : 1,
                status: !deployed || completed ? 'completed' : 'progressing',
                steps: [
                  {
                    status: !deployed || completed ? 'completed' : 'pending',
                    step_size: { percentage: 100 },
                  },
                ],
              },
            ],
      });
    }),
    sleep: vi.fn(async (ms) => {
      vi.setSystemTime(Date.now() + ms);
    }),
  };
  const config = {
    accountId: 'account',
    sourceCommit: 'a'.repeat(40),
    environment: 'staging',
  } as InstallerEngineConfig;
  const env = {
    RESOURCE_PREFIX: 'sam',
    PULUMI_STACK: 'staging',
    CLOUDFLARE_API_TOKEN: 'private',
    CONTAINER_ROLLOUT_POLL_INTERVAL_MS: '1',
    CONTAINER_ROLLOUT_TIMEOUT_MS: '10',
  };
  return {
    root,
    runner,
    config,
    env,
    calls,
    complete: () => {
      completed = true;
    },
  };
}
describe('installation service API publication rollout gate', () => {
  it('snapshots before deployment and cannot report completion while rollout is pending', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.env.CONTAINER_ROLLOUT_TIMEOUT_MS = '10000';
    let release!: () => void;
    f.runner.sleep = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        })
    );
    let settled = false;
    const deployment = deployEngineApi(f.config, f.runner, f.root, f.env).then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(f.runner.sleep).toHaveBeenCalledTimes(1));
    expect(settled).toBe(false);
    expect(f.calls.indexOf('read-before')).toBeLessThan(f.calls.indexOf('deploy'));
    expect(f.calls.indexOf('deploy')).toBeLessThan(f.calls.indexOf('read-after'));
    f.complete();
    release();
    await deployment;
    expect(settled).toBe(true);
  });
  it('fails publication on rollout timeout', async () => {
    vi.useFakeTimers();
    const f = fixture();
    await expect(deployEngineApi(f.config, f.runner, f.root, f.env)).rejects.toThrow(
      'Container rollout timed out'
    );
    expect(f.runner.run).toHaveBeenCalledTimes(1);
  });
  it('supports direct creation on a clean installation', async () => {
    const f = fixture(true);
    await expect(deployEngineApi(f.config, f.runner, f.root, f.env)).resolves.toBeUndefined();
    expect(f.runner.run).toHaveBeenCalledTimes(1);
    expect(f.calls[0]).toBe('read-before');
  });
});
