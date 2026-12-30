import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { classifyFailure } from '@simple-agent-manager/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Exercise the installed SDK, substituting only the platform container primitive.
vi.mock('@cloudflare/containers', async () => ({
  ...(await import('../../../node_modules/@cloudflare/containers/dist/index.js')),
}));
import { VmAgentContainer } from '../../../src/durable-objects/vm-agent-container';
import type { Env } from '../../../src/env';
import { updateAdminSettings } from '../../../src/services/admin-settings';
import * as settings from '../../../src/services/admin-settings-resolution';
import { createAdminSettingsEnv } from '../../helpers/admin-settings-env';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));
function fixture(recover: boolean, neverAnswers = false, env = {} as Env) {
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
  const asked = vi.fn();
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
    destroy: vi.fn(async () => {
      physical.running = false;
    }),
    getTcpPort: () => ({
      fetch: async (_url: string, init?: { signal?: AbortSignal }) => {
        if (!physical.running) throw new Error('container is not listening');
        if (!neverAnswers) return new Response('ok');
        asked();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('ping aborted')));
        });
      },
    }),
  };
  const boot: Promise<unknown>[] = [];
  let alarmAt: number | null = null;
  const setAlarm = vi.fn(async (at: number) => {
    alarmAt = at;
  });
  const deleteAlarm = vi.fn(async () => {
    alarmAt = null;
  });
  const sync = vi.fn(async () => {});
  const abort = vi.fn();
  const ctx = {
    id: { toString: () => 'same-container' },
    exports: { ContainerProxy: () => ({ fetch: vi.fn() }) },
    container: physical,
    waitUntil: () => {},
    abort,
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
      setAlarm,
      deleteAlarm,
      getAlarm: async () => alarmAt,
      sync,
    },
  };
  const instance = new VmAgentContainer(
    ctx as unknown as DurableObjectState<Record<string, never>>,
    env
  );
  const config = {
    nodeId: 'n',
    workspaceId: 'w',
    projectId: 'p',
    chatSessionId: 's',
    repository: 'owner/repo',
    branch: 'main',
    workspaceDir: '/workspaces/repo',
    controlPlaneUrl: 'https://api.example.com',
    vmAgentPort: 8080,
  };
  const launch = async () => {
    await Promise.all(boot.splice(0));
    return instance.launch(config, { nodeCallbackToken: 'private' });
  };
  /** The step a wake uses to start its container. Its callers need a database, so call it directly. */
  const start = async (abort: AbortSignal) => {
    await Promise.all(boot.splice(0));
    const wakeStep = instance as unknown as {
      startRuntime: (c: typeof config, s: object, abort: AbortSignal) => Promise<void>;
    };
    return wakeStep.startRuntime(config, { nodeCallbackToken: 'private' }, abort);
  };
  return {
    instance,
    launch,
    start,
    asked,
    setAlarm,
    deleteAlarm,
    sync,
    abort,
    physical,
    statuses,
    values,
  };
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
      code: 'provisioning',
      label: 'Instant startup failed',
      explanation: expect.stringContaining('baked_artifact_missing'),
    });
    expect(f.statuses).toEqual([78, 78]);
    expect(f.values.get('lifecycleStatus')).toBe('error');
  });
});

describe('a wake whose container accepts connections and never answers', () => {
  it('ends when the start is aborted, and is not started again', async () => {
    const f = fixture(true, true);
    f.physical.running = true;
    const stop = new AbortController();
    const outcome = f.start(stop.signal).then(
      () => 'started',
      (error: Error) => error.message
    );
    await vi.waitFor(() => expect(f.asked).toHaveBeenCalled());
    const startsBefore = f.physical.start.mock.calls.length;

    stop.abort();

    expect(await outcome).toBe('Container request aborted.');
    expect(f.physical.start).toHaveBeenCalledTimes(startsBefore);
  });
});

// The platform starts an alarm that is due even when it is deleted a moment later. For a chat that
// ended, that one more alarm brings an empty machine back.
describe('the object after its container was destroyed', () => {
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  /** SAM's rows, held back so that a test decides when the end is stored. */
  async function launched(env?: Env) {
    const f = fixture(true, false, env);
    await f.launch();
    const rows = vi
      .spyOn(f.instance as unknown as { markRuntimeEnded(): Promise<void> }, 'markRuntimeEnded')
      .mockResolvedValue(undefined);
    return { ...f, rows };
  }
  /** As sleep leaves it: the container is stopped, and the library deleted its alarm. */
  async function slept() {
    const f = await launched();
    f.values.set('lifecycleStatus', 'sleeping');
    f.physical.running = false;
    await f.instance.alarm();
    expect(f.deleteAlarm).toHaveBeenCalled();
    f.setAlarm.mockClear();
    f.deleteAlarm.mockClear();
    f.physical.start.mockClear();
    return f;
  }

  it('is unloaded after the teardown was answered, without an alarm', async () => {
    const f = await launched();

    await f.instance.destroyForUser();

    // The answer leaves here, and has most of a second to arrive.
    expect(f.physical.destroy).toHaveBeenCalledTimes(1);
    await pause(700);
    expect(f.abort).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(f.abort).toHaveBeenCalledTimes(1), { timeout: 3_000 });
    expect(f.deleteAlarm.mock.invocationCallOrder[0]).toBeLessThan(
      f.abort.mock.invocationCallOrder[0]!
    );
  });

  it('is not unloaded before the end is stored', async () => {
    const f = await launched();
    let store!: () => void;
    f.rows.mockImplementationOnce(() => new Promise((resolve) => (store = resolve)));

    await f.instance.destroyForUser();
    await vi.waitFor(() => expect(f.rows).toHaveBeenCalledTimes(1), { timeout: 3_000 });
    await pause(50);
    expect(f.values.get('lifecycleStatus')).toBe('stopping');
    expect(f.abort).not.toHaveBeenCalled();

    store();
    await vi.waitFor(() => expect(f.abort).toHaveBeenCalledTimes(1));
    expect(f.values.get('lifecycleStatus')).toBe('stopped');
  });

  it('waits for an alarm that still stores the end, and stores it once', async () => {
    const f = await launched();
    let store!: () => void;
    f.rows.mockImplementationOnce(() => new Promise((resolve) => (store = resolve)));

    await f.instance.destroyForUser();
    const alarm = f.instance.alarm();
    await vi.waitFor(() => expect(f.rows).toHaveBeenCalledTimes(1));
    await pause(1_200);
    expect(f.abort).not.toHaveBeenCalled();

    store();
    await alarm;
    await vi.waitFor(() => expect(f.abort).toHaveBeenCalledTimes(1));
    expect(f.rows).toHaveBeenCalledTimes(1);
  });

  it('waits for an alarm that has stored the end but still runs', async () => {
    const f = await launched();
    let finish!: () => void;
    f.deleteAlarm.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));

    await f.instance.destroyForUser();
    const alarm = f.instance.alarm();
    await vi.waitFor(() => expect(f.values.get('lifecycleStatus')).toBe('stopped'));
    await pause(1_200);
    expect(f.abort).not.toHaveBeenCalled();

    finish();
    await alarm;
    await vi.waitFor(() => expect(f.abort).toHaveBeenCalledTimes(1));
  });

  it('stays loaded, with its alarm, when the end cannot be stored', async () => {
    const f = await launched();
    f.rows.mockRejectedValueOnce(new Error('storage is away'));
    f.setAlarm.mockClear();

    await f.instance.destroyForUser();
    await vi.waitFor(() => expect(f.rows).toHaveBeenCalledTimes(1), { timeout: 3_000 });
    await pause(50);

    expect(f.abort).not.toHaveBeenCalled();
    expect(f.deleteAlarm).not.toHaveBeenCalled();
    expect(f.setAlarm).not.toHaveBeenCalled();

    // That alarm stores the end, and then the object is unloaded after all.
    await f.instance.alarm();
    expect(f.rows).toHaveBeenCalledTimes(2);
    expect(f.values.get('lifecycleStatus')).toBe('stopped');
    await vi.waitFor(() => expect(f.abort).toHaveBeenCalledTimes(1), { timeout: 3_000 });
  });

  it('gets an alarm when the end of a sleeping chat cannot be stored, and starts nothing', async () => {
    const f = await slept();
    f.rows.mockRejectedValueOnce(new Error('storage is away'));

    await f.instance.destroyForUser();
    await vi.waitFor(() => expect(f.setAlarm).toHaveBeenCalledTimes(1), { timeout: 3_000 });
    expect(f.values.get('lifecycleStatus')).toBe('stopping');
    expect(f.abort).not.toHaveBeenCalled();

    await f.instance.alarm();
    expect(f.values.get('lifecycleStatus')).toBe('stopped');
    await vi.waitFor(() => expect(f.abort).toHaveBeenCalledTimes(1), { timeout: 3_000 });
    expect(f.setAlarm).toHaveBeenCalledTimes(1);
    expect(f.physical.start).not.toHaveBeenCalled();
  });

  it('gets no alarm when a sleeping chat is unloaded, or fails to be after its end is stored', async () => {
    const f = await slept();
    f.sync.mockRejectedValueOnce(new Error('storage is away'));

    await f.instance.destroyForUser();
    await vi.waitFor(() => expect(f.values.get('lifecycleStatus')).toBe('stopped'), {
      timeout: 3_000,
    });
    await pause(50);
    expect(f.abort).not.toHaveBeenCalled();

    await f.instance.destroyForUser();
    await vi.waitFor(() => expect(f.abort).toHaveBeenCalledTimes(1), { timeout: 3_000 });
    expect(f.setAlarm).not.toHaveBeenCalled();
  });

  it('is unloaded once when an alarm comes before and one after', async () => {
    const f = await launched();

    await f.instance.destroyForUser();
    await f.instance.alarm();
    await vi.waitFor(() => expect(f.abort).toHaveBeenCalledTimes(1), { timeout: 3_000 });
    await f.instance.alarm();
    await pause(1_200);

    expect(f.abort).toHaveBeenCalledTimes(1);
  });

  it('stays loaded, with its alarm, when the chat started again in the meantime', async () => {
    const f = await launched();

    await f.instance.destroyForUser();
    f.values.set('lifecycleStatus', 'launching');
    await pause(1_200);

    expect(f.abort).not.toHaveBeenCalled();
    expect(f.deleteAlarm).not.toHaveBeenCalled();
    expect(f.rows).not.toHaveBeenCalled();
  });

  it('stays loaded when the chat starts again just before it would be unloaded', async () => {
    const f = await launched();
    f.deleteAlarm.mockImplementationOnce(async () => {
      f.values.set('lifecycleStatus', 'launching');
    });

    await f.instance.destroyForUser();
    await vi.waitFor(() => expect(f.deleteAlarm).toHaveBeenCalled(), { timeout: 3_000 });
    await pause(50);

    expect(f.abort).not.toHaveBeenCalled();
  });

  it('stays loaded when the container could not be destroyed', async () => {
    const f = await launched();
    f.physical.destroy.mockRejectedValueOnce(new Error('still running'));

    await expect(f.instance.destroyForUser()).rejects.toThrow('still running');
    await pause(1_200);

    expect(f.abort).not.toHaveBeenCalled();
  });
});

describe('the time before the object is unloaded', () => {
  const NAME = 'operations.instantUnloadDelayMs' as const;
  /** Ends a chat and says after how long its object was unloaded, on the real clock. */
  async function unloadedAfter(env: Env): Promise<number> {
    const f = fixture(true, false, env);
    await f.launch();
    vi.spyOn(
      f.instance as unknown as { markRuntimeEnded(): Promise<void> },
      'markRuntimeEnded'
    ).mockResolvedValue(undefined);
    await f.instance.destroyForUser();
    const at = Date.now();
    await vi.waitFor(() => expect(f.abort).toHaveBeenCalledTimes(1), { timeout: 4_800 });
    expect(f.values.get('lifecycleStatus')).toBe('stopped');
    return Date.now() - at;
  }
  /** The default of 1 s, with room for a slow machine. */
  const expectDefault = (ms: number) => {
    expect(ms).toBeGreaterThanOrEqual(950);
    expect(ms).toBeLessThan(1_800);
  };
  let sqlite: ReturnType<typeof createAdminSettingsEnv>['sqlite'], env: Env;
  beforeEach(() => ({ sqlite, env } = createAdminSettingsEnv()));
  afterEach(() => {
    vi.restoreAllMocks();
    sqlite.close();
  });

  it('is the setting of the installation, read once for a teardown', async () => {
    const read = vi.spyOn(settings, 'resolveAdminSetting');
    expectDefault(await unloadedAfter(env));
    expect(read.mock.calls.filter(([, name]) => name === NAME)).toHaveLength(1);

    await updateAdminSettings(env, { actorUserId: 'admin', changes: [{ name: NAME, value: 500 }] });
    expect(await unloadedAfter(env)).toBeLessThan(950);

    await updateAdminSettings(env, {
      actorUserId: 'admin',
      changes: [{ name: NAME, value: 2_000 }],
    });
    expect(await unloadedAfter(env)).toBeGreaterThanOrEqual(1_950);
  }, 15_000);

  it.each([0, 499, 3_001, 600_000])('cannot be set to %i ms', async (value) => {
    await expect(
      updateAdminSettings(env, { actorUserId: 'admin', changes: [{ name: NAME, value }] })
    ).rejects.toMatchObject({ statusCode: 400 });
    // Also not past the settings page: a stored value outside the bounds is not used.
    sqlite
      .prepare('INSERT INTO platform_settings(key,value,updated_at) VALUES (?,?,CURRENT_TIMESTAMP)')
      .run(NAME, `${value}`);
    expectDefault(await unloadedAfter(env));
  });

  it.each(['', 'null', 'soon', '"700"'])('is the default when `%s` is stored', async (value) => {
    sqlite
      .prepare('INSERT INTO platform_settings(key,value,updated_at) VALUES (?,?,CURRENT_TIMESTAMP)')
      .run(NAME, value);
    expectDefault(await unloadedAfter(env));
  });

  it.each<[string, () => void]>([
    [
      'the database refuses the read',
      () =>
        vi.spyOn(env.DATABASE, 'prepare').mockImplementation(() => {
          throw new Error('database is away');
        }),
    ],
    [
      'the read fails in another way',
      () => vi.spyOn(settings, 'resolveAdminSetting').mockRejectedValue(new Error('unexpected')),
    ],
    [
      'the read never ends',
      () => vi.spyOn(settings, 'resolveAdminSetting').mockReturnValue(new Promise(() => {})),
    ],
  ])('is the default when %s', async (_case, arrange) => {
    await updateAdminSettings(env, {
      actorUserId: 'admin',
      changes: [{ name: NAME, value: 3_000 }],
    });
    settings.__resetAdminSettingsCacheForTest();
    arrange();

    expectDefault(await unloadedAfter(env));
  });
});

describe('the alarm after the end of a container', () => {
  async function ended() {
    const f = fixture(true);
    await f.launch();
    const onStop = vi.spyOn(f.instance, 'onStop').mockResolvedValue(undefined);
    await f.instance.destroyForUser();
    f.setAlarm.mockClear();
    f.deleteAlarm.mockClear();
    return { ...f, onStop };
  }

  it.each(['stopping', 'stopped'])('sets no other alarm when the chat is %s', async (status) => {
    const f = await ended();
    f.values.set('lifecycleStatus', status);

    await f.instance.alarm();

    expect(f.onStop).toHaveBeenCalledTimes(1);
    expect(f.setAlarm).not.toHaveBeenCalled();
  });

  it('is left to the SDK when the chat did not end', async () => {
    const f = await ended();
    f.values.set('lifecycleStatus', 'sleeping');

    await f.instance.alarm();

    expect(f.setAlarm).toHaveBeenCalled();
  });

  it('is left to the SDK while the container still runs', async () => {
    const f = await ended();
    f.physical.running = true;

    void f.instance.alarm();

    await vi.waitFor(() => expect(f.setAlarm).toHaveBeenCalled());
    expect(f.onStop).not.toHaveBeenCalled();
  });

  it('fails, so that it runs again, when the end could not be stored', async () => {
    const f = await ended();
    f.onStop.mockRejectedValueOnce(new Error('storage is away'));

    await expect(f.instance.alarm()).rejects.toThrow('storage is away');
    expect(f.deleteAlarm).not.toHaveBeenCalled();

    await f.instance.alarm();
    expect(f.onStop).toHaveBeenCalledTimes(2);
  });
});
