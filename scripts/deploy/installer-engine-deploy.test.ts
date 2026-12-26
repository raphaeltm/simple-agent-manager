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
function fixture(fresh = false, failBeforeDeploy: Array<() => Response> = []) {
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
      const failure = deployed ? undefined : failBeforeDeploy.shift();
      if (failure) return failure();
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
    CONTAINER_SNAPSHOT_RETRY_INITIAL_MS: '1',
    CONTAINER_SNAPSHOT_RETRY_MAX_MS: '2',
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
  it.each([
    [true, ['--containers-rollout', 'immediate']],
    [undefined, []],
  ] as const)('replaces containers in one step only in staging mode (%s)', async (mode, flags) => {
    const f = fixture(true);
    const config = { ...f.config, ...(mode ? { stagingMode: mode } : {}) };
    await deployEngineApi(config, f.runner, f.root, f.env);
    const args = vi.mocked(f.runner.run).mock.calls[0][0].args;
    expect(args).toContain('--message');
    expect(args.slice(args.indexOf('--message') + 2)).toEqual([...flags]);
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
  // 2026-12-24 production: one Cloudflare 500 on the pre-deploy snapshot stopped the update after
  // the web app was already published, leaving it calling routes the old API did not have.
  it('retries a transient pre-deploy snapshot read, then publishes', async () => {
    vi.useFakeTimers();
    const f = fixture(false, [
      () => new Response('do-not-log', { status: 500 }),
      () => new Response('do-not-log', { status: 429 }),
    ]);
    f.complete();
    await expect(deployEngineApi(f.config, f.runner, f.root, f.env)).resolves.toBeUndefined();
    expect(f.runner.run).toHaveBeenCalledTimes(1);
    expect(vi.mocked(f.runner.sleep).mock.calls).toEqual([[1], [2]]);
    expect(f.calls.slice(0, 4)).toEqual([
      'read-before',
      'read-before',
      'read-before',
      'read-before',
    ]);
    expect(f.calls.indexOf('deploy')).toBe(4);
  });
  it('does not publish when the pre-deploy snapshot stays unavailable past the deadline', async () => {
    vi.useFakeTimers();
    const f = fixture(
      false,
      Array.from({ length: 50 }, () => () => new Response('do-not-log', { status: 503 }))
    );
    await expect(deployEngineApi(f.config, f.runner, f.root, f.env)).rejects.toThrow(
      'Container snapshot timed out after 10ms; last read error Container rollout API HTTP 503'
    );
    expect(f.runner.run).not.toHaveBeenCalled();
  });
  it('does not retry or publish when the pre-deploy snapshot is refused', async () => {
    vi.useFakeTimers();
    const f = fixture(false, [() => new Response('do-not-log', { status: 403 })]);
    await expect(deployEngineApi(f.config, f.runner, f.root, f.env)).rejects.toThrow(
      'Container rollout API HTTP 403'
    );
    expect(f.runner.sleep).not.toHaveBeenCalled();
    expect(f.runner.run).not.toHaveBeenCalled();
  });
});
