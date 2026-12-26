import {
  evaluateWorkspaceReservationCapacity,
  resolveWorkspaceAdmissionPolicy,
  STALE_TELEMETRY_REASON,
} from '@simple-agent-manager/scheduler-core';
import { classifyFailure } from '@simple-agent-manager/shared';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { noAvailableMachineError } from '../../../src/durable-objects/task-runner/machine-pool-error';
import {
  findMachineWithFiles,
  findUsableRunningNode,
} from '../../../src/durable-objects/task-runner/machine-selection';
import { createSqliteD1WithBindLimit } from '../../helpers/sqlite-d1';

let sqlite: Database.Database;
let answering: Set<string>;

vi.mock('../../../src/durable-objects/task-runner/node-selection', () => ({
  // The health filter is the one the real selector applies in SQL.
  findNodeWithCapacity: async () => {
    const row = sqlite
      .prepare(
        `SELECT id, node_class AS nodeClass FROM nodes WHERE health_status != 'unhealthy' ORDER BY id`
      )
      .get() as { id: string; nodeClass: string } | undefined;
    return row ? { nodeId: row.id, capacityPlacementSnapshot: { nodeClass: row.nodeClass } } : null;
  },
  verifyNodeAgentHealthy: async () => true,
}));

const context = () =>
  ({
    env: { DATABASE: createSqliteD1WithBindLimit(sqlite), BASE_DOMAIN: 'example.test' },
  }) as never;
const state = { taskId: 'task-1', stepResults: {}, config: {} } as never;
const health = (id: string) =>
  (sqlite.prepare('SELECT health_status AS h FROM nodes WHERE id = ?').get(id) as { h: string }).h;

beforeEach(() => {
  sqlite = new Database(':memory:');
  sqlite.exec(
    `CREATE TABLE nodes (id TEXT, health_status TEXT, node_class TEXT);
     INSERT INTO nodes VALUES ('a', 'healthy', 'user-owned'), ('b', 'healthy', 'user-owned');`
  );
  vi.stubGlobal('fetch', async (url: string | URL) => {
    const id = new URL(String(url)).hostname.split('.')[0] ?? '';
    return answering.has(id)
      ? new Response('{}')
      : new Response('error code: 1033', { status: 530 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  sqlite.close();
});

describe('a machine that was just switched off', () => {
  it('is passed over for the next one that answers', async () => {
    answering = new Set(['b']);
    const found = await findUsableRunningNode(state, context());
    expect(found.node?.nodeId).toBe('b');
    expect([health('a'), health('b')]).toEqual(['unhealthy', 'healthy']);
  });

  it('is used when it answers', async () => {
    answering = new Set(['a', 'b']);
    expect((await findUsableRunningNode(state, context())).node?.nodeId).toBe('a');
    expect(health('a')).toBe('healthy');
  });

  it('gives the person something to act on when none answers', async () => {
    answering = new Set();
    const found = await findUsableRunningNode(state, context());
    expect(found).toEqual({ node: null, silentMachine: true });
    expect(noAvailableMachineError(state, found.silentMachine).message).toContain('did not answer');
  });

  it('does not send a chat that slept on it to another node in its place', async () => {
    const slept = { ...(state as object), config: { sleptIn: { nodeId: 'a' } } } as never;
    answering = new Set(['a', 'b']);
    expect((await findMachineWithFiles(slept, context()))?.nodeId).toBe('a');
    // Which other node is best depends on the pool, and is not decided here.
    answering = new Set(['b']);
    expect(await findMachineWithFiles(slept, context())).toBeNull();
  });

  it('gives way to a rented node in the same pool, which is not asked', async () => {
    answering = new Set();
    sqlite.exec(`INSERT INTO nodes VALUES ('c', 'healthy', 'managed')`);
    const found = await findUsableRunningNode(state, context());
    expect(found).toMatchObject({ node: { nodeId: 'c' }, silentMachine: true });
    expect([health('a'), health('b'), health('c')]).toEqual(['unhealthy', 'unhealthy', 'healthy']);
  });
});

const OFF = 'Your machine is not available';
const REFUSED = 'Your machine could not take the chat';

describe('a machine that is full', () => {
  // The reasons come from the scheduler itself, so a change of its wording shows up here.
  const refusal = (
    used: { cpuMillis?: number; memoryMb?: number; diskMb?: number },
    diskPercent = 10
  ) => {
    const { reasons } = evaluateWorkspaceReservationCapacity(
      {
        id: 'machine',
        nodeClass: 'user-owned',
        observedHardwareSource: 'observed',
        observedProviderInstanceVcpuCount: 4,
        observedProviderInstanceMemoryMb: 16_000,
        observedProviderInstanceDiskGb: 100,
        lastHeartbeatAt: new Date().toISOString(),
        lastMetrics: JSON.stringify({ cpuLoadAvg1: 0, memoryPercent: 5, diskPercent }),
      },
      {
        activeCount: 2,
        invalidCount: 0,
        exclusiveCount: 0,
        cpuMillis: 0,
        memoryMb: 0,
        diskMb: 0,
        ...used,
      },
      {
        cpuMillis: 2000,
        memoryMb: 4096,
        diskMb: 15_360,
        exclusiveNode: false,
        source: 'platform',
        sourceId: 'platform',
        version: 3,
      },
      resolveWorkspaceAdmissionPolicy({} as never)
    );
    const hosts = [{ location: 'own-machine', reasons }];
    return noAvailableMachineError(
      {
        config: { capacityPoolSelection: { scope: 'project' } },
        stepResults: { placementDiagnostics: { hosts } },
      } as never,
      false
    ).message;
  };

  it.each([
    [{ cpuMillis: 4000 }, 'CPU'],
    [{ memoryMb: 15_000 }, 'memory'],
    [{ diskMb: 100_000 }, 'disk space'],
    [{ cpuMillis: 4000, memoryMb: 15_000 }, 'CPU and memory'],
  ])('says what is short and what to do (%o)', (used, short) => {
    expect(refusal(used)).toBe(
      `No machine in this project's compute pool has enough free ${short} for this chat. Stop a chat that is open there, or add another machine to the pool.`
    );
  });

  it('says that the disk is nearly full, which stopping a chat does not change', () => {
    const message = refusal({}, 80);
    expect(message).toBe(
      "The disk of the machine in this project's compute pool is nearly full. Delete files you no longer need there, or add another machine to the pool."
    );
    expect(classifyFailure(message, 'node_selection')).toMatchObject({
      code: 'own-machine',
      label: "Your machine's disk is nearly full",
    });
    expect(refusal({ memoryMb: 15_000 }, 80)).toMatch(/enough free .*memory/);
  });

  it('says a machine is off even when it was full, and does not count it beside one that is on', () => {
    const message = (...hosts: string[][]) =>
      noAvailableMachineError(
        {
          config: {},
          stepResults: {
            placementDiagnostics: {
              hosts: hosts.map((reasons) => ({ location: 'own-machine', reasons })),
            },
          },
        } as never,
        false
      ).message;
    const off = [STALE_TELEMETRY_REASON, 'CPU share budget would be exceeded'];
    expect(message(off)).toContain('did not answer');
    expect(message(off, ['memory reservation'])).toContain('enough free memory for');
  });

  it.each(['user', 'project', 'installation', undefined] as const)(
    'is told to the person as a problem with their machine, whatever the pool (%s)',
    (scope) => {
      const failure = (unreachable: boolean, ...reasons: string[]) =>
        classifyFailure(
          noAvailableMachineError(
            {
              config: scope ? { capacityPoolSelection: { scope } } : {},
              stepResults: reasons.length
                ? { placementDiagnostics: { hosts: [{ location: 'own-machine', reasons }] } }
                : {},
            } as never,
            unreachable
          ).message,
          'node_selection'
        );
      expect(failure(false)).toMatchObject({ code: 'own-machine', label: OFF });
      expect(failure(true)).toMatchObject({ code: 'own-machine', label: OFF });
      expect(failure(false, 'memory reservation')).toMatchObject({
        code: 'own-machine',
        label: REFUSED,
      });
      expect(failure(false, 'timed out while cancelled')).toMatchObject({
        code: 'own-machine',
        label: REFUSED,
      });
    }
  );

  it('says what to do for any other reason, without the internal words for it', () => {
    const hosts = [{ location: 'own-machine', reasons: ['CPU share budget', 'something else'] }];
    const state = { config: {}, stepResults: { placementDiagnostics: { hosts } } } as never;
    expect(noAvailableMachineError(state, false).message).toBe(
      'No machine in this pool can take this run now. Open the machine to see its state, or add another machine to the pool.'
    );
  });
});
