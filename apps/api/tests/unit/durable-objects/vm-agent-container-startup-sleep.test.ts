import { Container as HarnessContainer } from '@cloudflare/containers';
// Bypass the unit harness's no-op SDK alias so signal-before-await semantics are real.
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Container } from '../../../node_modules/@cloudflare/containers/dist/lib/container.js';
import * as schema from '../../../src/db/schema';
import { VmAgentContainer } from '../../../src/durable-objects/vm-agent-container';
import {
  STARTUP_SLEEP_STOP_KEY,
  type StartupSleepStopInput,
} from '../../../src/durable-objects/vm-agent-container-startup-sleep';
import type { Env } from '../../../src/env';
import { withTimeout } from '../../../src/services/sandbox';
import { createSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

vi.mock('../../../src/services/jwt', () => ({
  signNodeManagementToken: async () => ({ token: 'node-management-token' }),
}));

const grant = {
  version: 1,
  taskId: 'task',
  workspaceId: 'workspace',
  nodeId: 'node',
  userId: 'user',
  projectId: 'project',
  chatSessionId: 'chat',
  agentSessionId: 'agent',
  nodeRuntimeIncarnationId: 'runtime1',
  workspaceGeneration: 'w1',
};
const config = {
  nodeId: 'node',
  workspaceId: 'workspace',
  projectId: 'project',
  chatSessionId: 'chat',
  repository: '',
  branch: '',
  workspaceDir: '',
  controlPlaneUrl: '',
  vmAgentPort: 8080,
};
const request = (): StartupSleepStopInput => ({
  deadlineAt: Date.now() + 10000,
  scope: {
    workspaceId: 'workspace',
    agentSessionId: 'agent',
    workspaceMutationFenceId: 'held-fence',
    userId: 'user',
    nodeRuntimeIncarnationId: 'runtime1',
    workspaceGeneration: 'w1',
    snapshotGeneration: 'snapshot1',
    sleepClaimId: 'claim1',
    startupFailureIntentJson: JSON.stringify(grant),
  },
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('scoped startup container stop at the actual SDK boundary', () => {
  let sqlite: Database.Database;
  let env: Env;
  beforeEach(() => {
    sqlite = new Database(':memory:');
    createSchemaTables(sqlite, [
      schema.nodes,
      schema.workspaces,
      schema.sessionSnapshots,
      schema.agentSessions,
      schema.tasks,
    ]);
    env = { DATABASE: createSqliteD1(sqlite) } as Env;
    sqlite.exec(`INSERT INTO nodes (id,user_id,runtime,status,runtime_incarnation_id) VALUES ('node','user','cf-container','running','runtime1');
      INSERT INTO workspaces (id,user_id,node_id,project_id,chat_session_id,status,eviction_generation)
        VALUES ('workspace','user','node','project','chat','running','w1');
      INSERT INTO tasks (id,user_id,workspace_id,project_id,chat_session_id,status) VALUES ('task','creator','workspace','project','chat','failed');
      INSERT INTO agent_sessions (id,user_id,workspace_id,status) VALUES ('agent','user','workspace','error');`);
    sqlite
      .prepare(
        `INSERT INTO session_snapshots (id,workspace_id,node_id,user_id,project_id,chat_session_id,runtime,agent_session_id,
      sleep_status,sleep_claim_id,snapshot_generation,startup_failure_intent_json)
      VALUES ('snapshot','workspace','node','user','project','chat','cf-container','agent','stopping','claim1','snapshot1',?)`
      )
      .run(JSON.stringify(grant));
    sqlite
      .prepare('UPDATE session_snapshots SET manifest_json=?')
      .run(JSON.stringify({ workspaceMutationFenceId: 'held-fence' }));
  });
  afterEach(() => {
    sqlite.close();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function fixture(onSignal?: () => void, sync = async () => {}, fenceStatus = 200) {
    const values = new Map<string, unknown>([
      ['launchConfig', config],
      ['lifecycleStatus', 'running'],
    ]);
    const storage = {
      get: async (key: string) => values.get(key),
      put: async (key: string, value: unknown) => {
        values.set(key, value);
      },
      delete: async (key: string) => values.delete(key),
    };
    const verifyFence = vi.fn(
      async (_request: Request) => new Response(null, { status: fenceStatus })
    );
    const container = {
      running: true,
      signal: vi.fn(() => onSignal?.()),
      getTcpPort: () => ({ fetch: verifyFence }),
    };
    const sdk = { container, syncPendingStoppedEvents: sync };
    const proto = VmAgentContainer.prototype as unknown as Record<
      string,
      (...args: never[]) => unknown
    >;
    const fake = {
      env,
      ctx: { storage, container },
      lifecycleChain: Promise.resolve(),
      wakeChain: Promise.resolve(),
      withLifecycleLock: proto.withLifecycleLock,
      startConfiguredContainer: proto.startConfiguredContainer,
      markActiveWorkEnded: vi.fn(async () => {}),
      clearKeepaliveSchedule: vi.fn(async () => {}),
      startRuntime: vi.fn(async () => {}),
      // Real SDK stop sends its signal synchronously before awaiting event synchronization.
      stop: vi.fn(() => Container.prototype.stop.call(sdk as unknown as Container)),
    };
    const sleep = (input = request()) =>
      VmAgentContainer.prototype.sleepForUser.call(fake as never, input);
    const launch = () =>
      VmAgentContainer.prototype.launch.call(fake as never, config, { nodeCallbackToken: '' });
    const wake = () => proto.ensureAwake?.call(fake);
    return { fake, values, container, sleep, launch, wake, verifyFence };
  }

  it.each([
    "UPDATE nodes SET runtime_incarnation_id='replacement'",
    "UPDATE session_snapshots SET sleep_claim_id='replacement'",
    "UPDATE session_snapshots SET snapshot_generation='replacement'",
    "UPDATE workspaces SET eviction_generation='replacement'",
  ])('refuses stale scope before physical signal: %s', async (mutation) => {
    const f = fixture();
    sqlite.exec(mutation);
    await expect(f.sleep()).rejects.toThrow('claim changed');
    expect(f.container.signal).not.toHaveBeenCalled();
  });

  it('refuses physical stop if the held runtime fence was lost after capture', async () => {
    const f = fixture(undefined, async () => {}, 409);
    await expect(f.sleep()).rejects.toThrow('mutation fence is not held (409)');
    expect(f.container.signal).not.toHaveBeenCalled();
    expect(f.verifyFence).toHaveBeenCalledOnce();
    const request = f.verifyFence.mock.calls[0]?.[0];
    expect(request?.url).toContain(
      '/workspaces/workspace/agent-sessions/agent/preservation-fence/verify'
    );
    expect(request?.headers.get('Authorization')).toBe('Bearer node-management-token');
    expect(await request?.json()).toEqual({
      mutationFenceId: 'held-fence',
      snapshotGeneration: 'snapshot1',
    });
    expect(f.values.has(STARTUP_SLEEP_STOP_KEY)).toBe(true);
  });

  it('refuses a stale completed-manifest fence before probing or stopping', async () => {
    const f = fixture();
    sqlite
      .prepare('UPDATE session_snapshots SET manifest_json=?')
      .run(JSON.stringify({ workspaceMutationFenceId: 'replacement' }));
    await expect(f.sleep()).rejects.toThrow('mutation fence changed');
    expect(f.verifyFence).not.toHaveBeenCalled();
    expect(f.container.signal).not.toHaveBeenCalled();
  });

  it('does not claim release when SIGTERM returns while the instance is still running', async () => {
    const f = fixture();
    await expect(f.sleep()).rejects.toThrow('awaiting confirmed release');
    expect(f.container.signal).toHaveBeenCalledOnce();
    expect(f.values.has(STARTUP_SLEEP_STOP_KEY)).toBe(true);
    await expect(f.launch()).rejects.toThrow('awaiting confirmed container release');
    await expect(f.wake()).rejects.toThrow('awaiting confirmed container release');
    expect(f.fake.startRuntime).not.toHaveBeenCalled();
    f.container.running = false;
    await f.sleep();
    expect(f.container.signal).toHaveBeenCalledOnce();
    expect(f.values.get('lifecycleStatus')).toBe('sleeping');
    expect(f.values.has(STARTUP_SLEEP_STOP_KEY)).toBe(false);
  });

  it('keeps accepted stop fenced after caller timeout and expires a duplicate waiting behind it', async () => {
    vi.useFakeTimers();
    const held = deferred();
    const signalled = deferred();
    const f = fixture(
      () => signalled.resolve(),
      () => held.promise
    );
    const first = f.sleep();
    await signalled.promise;
    const timed = withTimeout(first, 5, 'caller expired');
    const duplicate = f.sleep({ ...request(), deadlineAt: Date.now() + 5 });
    const duplicateAssertion = expect(duplicate).rejects.toThrow(
      'deadline expired before admission'
    );
    const timedAssertion = expect(timed).rejects.toThrow('caller expired');
    await vi.advanceTimersByTimeAsync(6);
    await timedAssertion;
    const launch = f.launch();
    const launchAssertion = expect(launch).rejects.toThrow('awaiting confirmed container release');
    expect(f.fake.startRuntime).not.toHaveBeenCalled();
    expect(f.container.signal).toHaveBeenCalledOnce();
    f.container.running = false;
    held.resolve();
    await first;
    await duplicateAssertion;
    await launchAssertion;
    expect(f.container.signal).toHaveBeenCalledOnce();
    expect(f.fake.startRuntime).not.toHaveBeenCalled();
    await f.launch();
    expect(f.fake.startRuntime).toHaveBeenCalledOnce();
  });
  it('refuses real SDK implicit autostart when an in-flight proxy health read lands after confirmed sleep', async () => {
    const f = fixture();
    const reading = deferred();
    const releaseRead = deferred();
    const starts = vi
      .spyOn(HarnessContainer.prototype, 'startAndWaitForPorts')
      .mockImplementation(async () => {
        f.container.running = true;
      });
    const portFetch = vi.fn(async () =>
      Object.assign(new Response(null, { status: 204 }), { webSocket: null })
    );
    const proxySdk = {
      requestAndPortFromContainerFetchArgs: () => ({
        request: new Request('http://runtime/'),
        port: 8080,
      }),
      state: {
        getState: async () => {
          reading.resolve();
          await releaseRead.promise;
          return { status: 'healthy' };
        },
      },
      container: Object.assign(f.container, { getTcpPort: () => ({ fetch: portFetch }) }),
      startAndWaitForPorts: VmAgentContainer.prototype.startAndWaitForPorts.bind(f.fake as never),
      inflightRequests: 0,
      renewActivityTimeout: () => {},
      decrementInflight: () => {},
    };
    const responsePromise = Container.prototype.containerFetch.call(
      proxySdk as unknown as Container,
      new Request('http://runtime/')
    );
    await reading.promise;
    f.container.running = false;
    await f.sleep();
    releaseRead.resolve();
    const response = await responsePromise;
    expect(response.status).toBe(500);
    expect(await response.text()).toContain('does not admit an implicit start');
    expect(starts).not.toHaveBeenCalled();
    expect(portFetch).not.toHaveBeenCalled();
    // The same SDK path still admits an ordinary running lifecycle's health repair.
    f.values.set('lifecycleStatus', 'running');
    expect(
      (
        await Container.prototype.containerFetch.call(
          proxySdk as unknown as Container,
          new Request('http://runtime/')
        )
      ).status
    ).toBe(204);
    expect(starts).toHaveBeenCalledOnce();
    expect(portFetch).toHaveBeenCalledOnce();
  });

  it('does not reenter its lifecycle mutex from SDK readiness stop/error callbacks', async () => {
    const f = fixture();
    const proto = VmAgentContainer.prototype as unknown as Record<
      string,
      (...args: never[]) => unknown
    >;
    const recovery = vi.fn(() =>
      proto.withLifecycleLock?.call(f.fake, async () => undefined as never)
    );
    const sdkFake = Object.assign(f.fake, {
      getPortsToCheck: async () => [8080],
      syncPendingStoppedEvents: async () => {
        await VmAgentContainer.prototype.onStop.call(f.fake as never, {
          exitCode: 0,
          reason: 'exit',
        });
        await VmAgentContainer.prototype.onError.call(
          f.fake as never,
          new Error('SDK startup failure')
        );
      },
      startContainerIfNotRunning: vi.fn(async () => 0),
      waitForPort: async () => 0,
      setupMonitorCallbacks: () => {},
      state: { setHealthy: async () => {} },
      onStart: async () => {},
      beginUnexpectedRecovery: recovery,
    });
    Object.assign(f.fake.ctx, { blockConcurrencyWhile: async (run: () => Promise<void>) => run() });
    vi.spyOn(HarnessContainer.prototype, 'startAndWaitForPorts').mockImplementation(async function (
      ...args
    ) {
      await Container.prototype.startAndWaitForPorts.apply(sdkFake as unknown as Container, args);
    });
    await withTimeout(
      VmAgentContainer.prototype.startAndWaitForPorts.call(f.fake as never, 8080),
      100,
      'reentrant SDK deadlock'
    );
    expect(sdkFake.startContainerIfNotRunning).toHaveBeenCalledOnce();
    expect(recovery).not.toHaveBeenCalled();
    // An ordinary crash after startup retains the existing recovery behavior.
    await VmAgentContainer.prototype.onStop.call(f.fake as never, { exitCode: 1, reason: 'exit' });
    expect(recovery).toHaveBeenCalledOnce();
  });
});
