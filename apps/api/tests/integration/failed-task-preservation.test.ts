/**
 * Vertical slice for failed-task work preservation (idea 01M1XGHX7NQZQYWQRV5C1PJ60N,
 * policy a3780107): a task that FAILS while its workspace holds unpushed work must
 * attempt a verified snapshot, then remove idle compute after bounded failures
 * while retaining the conversation and any successful backups.
 *
 * Real: D1 lifecycle state (SQLite), `cleanupTerminalTaskResources` (the choke
 * point the VM-agent failure callback and the status route call), the preservation
 * decision, the scheduled session-sleep sweep, `sleepWorkspaceSession`, snapshot
 * lifecycle writes, and the resumer's own claim gate. Substituted: ProjectData, the
 * VM agent, R2 and the NodeLifecycle DO — the external control planes.
 */
import { runMigrations } from '@simple-agent-manager/project-data/internal/do/migrations';
import {
  getSessionState as readProjectDataSessionState,
  upsertActivityState,
} from '@simple-agent-manager/project-data/internal/do/session-state';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../src/db/schema';
import type { Env } from '../../src/env';
import { emptyResult, resolveCleanupConfig } from '../../src/scheduled/node-cleanup/shared';
import { sweepTerminalCfContainers } from '../../src/scheduled/node-cleanup/terminal-cf-container-phase';
import { sweepOrphanedWorkspaces } from '../../src/scheduled/node-cleanup/workspace-phases';
import { runSessionSleepSweep } from '../../src/scheduled/session-sleep';
import {
  failedTaskNoticeId,
  failedTaskWorkLossMessage,
} from '../../src/services/failed-task-preservation';
import {
  claimSessionSnapshotRecovery,
  finalizeSessionSnapshotSleeping,
  markSessionSnapshotAwakeInPlace,
} from '../../src/services/session-snapshots';
import { cleanupTerminalTaskResources } from '../../src/services/task-terminal-cleanup';
import { createSchemaTables, createSqliteD1 } from '../helpers/sqlite-d1';
import { createSqlStorage } from '../unit/durable-objects/sql-storage-test-utils';

const mocks = vi.hoisted(() => ({
  cleanupTaskRun: vi.fn(),
  stopNodeResources: vi.fn(),
  failSession: vi.fn(),
  stopSession: vi.fn(),
  persistMessage: vi.fn(),
  getAcpSession: vi.fn(),
  getSession: vi.fn(),
  getSessionState: vi.fn(),
  sleepSession: vi.fn(),
  finishConfirmedSessionSleep: vi.fn(),
  transitionAcpSession: vi.fn(),
  hibernateAgentSessionOnNode: vi.fn(),
  stopWorkspaceOnNode: vi.fn(),
  sleepVmAgentContainer: vi.fn(),
  markIdle: vi.fn(),
  scheduleWorkspaceDeletion: vi.fn(),
  r2Head: vi.fn(),
  r2Delete: vi.fn(),
  stopComputeTracking: vi.fn(),
  cancelVmTaskAdmission: vi.fn(),
}));

vi.mock('../../src/services/nodes', () => ({
  stopNodeResources: (...args: unknown[]) => mocks.stopNodeResources(...args),
  deleteNodeResourcesStrict: vi.fn(),
}));

vi.mock('../../src/services/node-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/node-agent')>()),
  getNodeAgentBackgroundRequestTimeoutMs: () => 5000,
  hibernateAgentSessionOnNode: (...args: unknown[]) => mocks.hibernateAgentSessionOnNode(...args),
  stopWorkspaceOnNode: (...args: unknown[]) => mocks.stopWorkspaceOnNode(...args),
}));

vi.mock('../../src/services/project-data', () => ({
  failSession: (...args: unknown[]) => mocks.failSession(...args),
  stopSession: (...args: unknown[]) => mocks.stopSession(...args),
  persistMessage: (...args: unknown[]) => mocks.persistMessage(...args),
  getAcpSession: (...args: unknown[]) => mocks.getAcpSession(...args),
  getSession: (...args: unknown[]) => mocks.getSession(...args),
  getSessionState: (...args: unknown[]) => mocks.getSessionState(...args),
  sleepSession: (...args: unknown[]) => mocks.sleepSession(...args),
  finishConfirmedSessionSleep: (...args: unknown[]) => mocks.finishConfirmedSessionSleep(...args),
  transitionAcpSession: (...args: unknown[]) => mocks.transitionAcpSession(...args),
}));

vi.mock('../../src/services/compute-usage', () => ({
  stopComputeTracking: (...args: unknown[]) => mocks.stopComputeTracking(...args),
}));

vi.mock('../../src/services/task-runner', () => ({
  cleanupTaskRun: (...args: unknown[]) => mocks.cleanupTaskRun(...args),
}));

vi.mock('../../src/services/vm-admission-control', () => ({
  cancelVmTaskAdmission: (...args: unknown[]) => mocks.cancelVmTaskAdmission(...args),
}));

vi.mock('../../src/services/vm-agent-container', () => ({
  markVmAgentContainerActiveWorkStarted: vi.fn(),
  sleepVmAgentContainer: (...args: unknown[]) => mocks.sleepVmAgentContainer(...args),
}));

const START = new Date('2026-09-25T09:00:00.000Z');
const HOME_SHA256 = 'cd'.repeat(32);
const WIP_SHA256 = 'ef'.repeat(32);
const SNAPSHOT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const WORK_LOSS_NOTICE_ID = failedTaskNoticeId('work-loss', 'task-1', 'chat-1');
const HOUR = 60 * 60 * 1000;

function checksumBytes(hex: string): ArrayBuffer {
  return Uint8Array.from(Buffer.from(hex, 'hex')).buffer;
}

describe('failed-task work preservation vertical slice', () => {
  let sqlite: Database.Database;
  let env: Env;
  let order: string[];
  let projectDataStatus: string;
  let capture: 'complete' | 'transcript-only';

  function seedFailedTask(
    runtime: 'vm' | 'cf-container',
    taskStatus = 'failed',
    failedAt = START.toISOString()
  ) {
    sqlite
      .prepare(
        `INSERT INTO nodes (id, user_id, status, node_role, node_class, runtime)
         VALUES ('node-1', 'user-1', 'running', 'workspace', 'managed', ?)`
      )
      .run(runtime);
    sqlite
      .prepare(
        `INSERT INTO workspaces (id, node_id, project_id, user_id, chat_session_id, status, updated_at)
         VALUES ('workspace-1', 'node-1', 'project-1', 'user-1', 'chat-1', 'running', ?)`
      )
      .run(START.toISOString());
    // The row as the VM-agent failure callback leaves it: terminal before cleanup runs.
    sqlite
      .prepare(
        `INSERT INTO tasks
           (id, project_id, user_id, workspace_id, chat_session_id, status, error_message,
            completed_at, updated_at)
         VALUES ('task-1', 'project-1', 'user-1', 'workspace-1', 'chat-1', ?, 'Agent prompt failed', ?, ?)`
      )
      .run(taskStatus, failedAt, failedAt);
    sqlite
      .prepare(
        `INSERT INTO session_summaries
           (id, project_id, user_id, status, task_id, workspace_id, message_count, started_at, updated_at)
         VALUES ('chat-1', 'project-1', 'user-1', 'active', 'task-1', 'workspace-1', 4, ?, ?)`
      )
      .run(START.getTime(), START.getTime());
    sqlite
      .prepare(
        `INSERT INTO agent_sessions (id, workspace_id, status, agent_type, created_at)
         VALUES ('agent-1', 'workspace-1', 'running', 'claude-code', ?)`
      )
      .run(START.toISOString());
  }

  function snapshotRow() {
    return sqlite
      .prepare(
        `SELECT status, degradation, sleep_status, sleep_after, sleeping_at, expires_at,
                wip_r2_key, home_r2_key
         FROM session_snapshots WHERE chat_session_id = 'chat-1'`
      )
      .get() as Record<string, unknown> | undefined;
  }

  /** Run `concurrent` (once) just before the next statement matching `pattern` is prepared. */
  function interleaveBefore(pattern: RegExp, concurrent: () => void) {
    const base = env.DATABASE;
    const state = { fired: false };
    env = {
      ...env,
      DATABASE: {
        ...base,
        prepare: (query: string) => {
          if (!state.fired && pattern.test(query)) {
            state.fired = true;
            concurrent();
          }
          return base.prepare(query);
        },
      } as unknown as D1Database,
    } as Env;
    return state;
  }

  const FALLBACK_CLAIM_WRITE = /^update "session_snapshots" set .*"sleep_claimed_at" = \?/i;

  /** Run the sweep as the scheduled handler does, then drain its background work. */
  async function sweepAndSettle(now: Date) {
    const background: Promise<unknown>[] = [];
    const sweep = await runSessionSleepSweep(env, now, {
      waitUntil: (promise) => background.push(promise),
    });
    await Promise.all(background);
    return { sweep, background };
  }

  function expectWorkLossNotice(reason: Parameters<typeof failedTaskWorkLossMessage>[0]) {
    expect(mocks.persistMessage).toHaveBeenCalledWith(
      env,
      'project-1',
      'chat-1',
      'system',
      failedTaskWorkLossMessage(reason),
      null,
      WORK_LOSS_NOTICE_ID
    );
  }

  /** An Instant task that failed 9h before START, slept, then woke in place at `wokeAt`. */
  async function wakeOldInstantFailure(wokeAt: Date) {
    seedFailedTask('cf-container', 'failed', new Date(START.getTime() - 9 * HOUR).toISOString());
    await cleanupTerminalTaskResources(env, 'task-1', { status: 'failed' });
    expect(await runSessionSleepSweep(env, START)).toMatchObject({ slept: 1 });
    mocks.persistMessage.mockClear();
    mocks.cleanupTaskRun.mockClear();
    vi.setSystemTime(wokeAt);
    await markSessionSnapshotAwakeInPlace(env, 'chat-1', 'task-1', 'workspace-1');
    // What the resumed container and ProjectData's wakeSession record.
    sqlite.prepare(`UPDATE nodes SET status = 'running' WHERE id = 'node-1'`).run();
    sqlite.prepare(`UPDATE workspaces SET status = 'running' WHERE id = 'workspace-1'`).run();
    sqlite.prepare(`UPDATE agent_sessions SET status = 'running' WHERE id = 'agent-1'`).run();
    projectDataStatus = 'active';
  }

  function statusOf(table: 'workspaces' | 'agent_sessions' | 'nodes', id: string) {
    return (
      sqlite.prepare(`SELECT status FROM ${table} WHERE id = ?`).get(id) as { status: string }
    ).status;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    vi.resetAllMocks();
    sqlite = new Database(':memory:');
    createSchemaTables(sqlite, [
      schema.projects,
      schema.nodes,
      schema.workspaces,
      schema.tasks,
      schema.taskStatusEvents,
      schema.sessionSummaries,
      schema.agentSessions,
      schema.sessionSnapshots,
      schema.computeUsage,
      schema.projectDataSessionLocations,
      // The retention a save is stamped with is an admin setting, read from this table.
      schema.platformSettings,
    ]);
    sqlite.exec(
      'CREATE UNIQUE INDEX idx_session_snapshots_chat_session_id ON session_snapshots(chat_session_id)'
    );
    sqlite
      .prepare(`INSERT INTO projects (id, warm_node_timeout_ms) VALUES ('project-1', 2700000)`)
      .run();

    order = [];
    projectDataStatus = 'active';
    capture = 'complete';
    mocks.stopComputeTracking.mockResolvedValue(1);
    mocks.cancelVmTaskAdmission.mockResolvedValue(undefined);
    mocks.getSessionState.mockResolvedValue({ activity: 'idle', activityAt: START.getTime() });
    mocks.getSession.mockImplementation(async () => ({
      workspaceId: 'workspace-1',
      status: projectDataStatus,
    }));
    // ProjectData's own transition rules: sleep only from active, fail from active|sleeping.
    mocks.sleepSession.mockImplementation(async () => {
      order.push('project-data-sleep');
      if (projectDataStatus !== 'active') return false;
      projectDataStatus = 'sleeping';
      return true;
    });
    mocks.failSession.mockImplementation(async () => {
      order.push('project-data-fail');
      projectDataStatus = 'failed';
    });
    mocks.persistMessage.mockImplementation(async () => {
      order.push('system-notice');
      return 'notice-1';
    });
    mocks.getAcpSession.mockResolvedValue(null);
    mocks.finishConfirmedSessionSleep.mockResolvedValue(true);
    mocks.cleanupTaskRun.mockImplementation(async () => {
      order.push('task-cleanup');
    });
    mocks.stopWorkspaceOnNode.mockImplementation(async () => {
      order.push('stop-workspace');
    });
    mocks.sleepVmAgentContainer.mockImplementation(async () => {
      order.push('sleep-container');
    });
    mocks.scheduleWorkspaceDeletion.mockResolvedValue(undefined);
    mocks.markIdle.mockResolvedValue(undefined);
    mocks.r2Head.mockImplementation(async (key: string) =>
      key.endsWith('/home.tar')
        ? { size: 4, checksums: { sha256: checksumBytes(HOME_SHA256) } }
        : key.endsWith('/wip.bundle')
          ? { size: 9, checksums: { sha256: checksumBytes(WIP_SHA256) } }
          : { size: 128, checksums: {} }
    );
    // The VM agent capturing the failed task's dirty workspace: the uncommitted
    // change lands in the WIP artifact. A stalled capture completes transcript-only.
    mocks.hibernateAgentSessionOnNode.mockImplementation(async () => {
      const generation = 'generation-final';
      const prefix = `session-snapshots/chat-1/${generation}`;
      if (capture === 'transcript-only') {
        sqlite
          .prepare(
            `UPDATE session_snapshots
             SET status = 'degraded', degradation = 'transcript-only',
                 snapshot_generation = ?, capture_generation = NULL,
                 manifest_r2_key = ?, manifest_json = ?
             WHERE chat_session_id = 'chat-1'`
          )
          .run(
            generation,
            `${prefix}/manifest.json`,
            JSON.stringify({
              version: 1,
              chatSessionId: 'chat-1',
              workspaceId: 'workspace-1',
              status: 'degraded',
              degradation: 'transcript-only',
              artifacts: {},
            })
          );
      } else {
        sqlite
          .prepare(
            `UPDATE session_snapshots
             SET status = 'available', degradation = 'none',
                 snapshot_generation = ?, capture_generation = NULL,
                 home_r2_key = ?, home_sha256 = ?, wip_r2_key = ?, wip_sha256 = ?,
                 manifest_r2_key = ?, manifest_json = ?
             WHERE chat_session_id = 'chat-1'`
          )
          .run(
            generation,
            `${prefix}/home.tar`,
            HOME_SHA256,
            `${prefix}/wip.bundle`,
            WIP_SHA256,
            `${prefix}/manifest.json`,
            JSON.stringify({
              version: 1,
              chatSessionId: 'chat-1',
              workspaceId: 'workspace-1',
              agentSessionId: 'agent-1',
              status: 'available',
              degradation: 'none',
              artifacts: {
                home: { sizeBytes: 4, sha256: HOME_SHA256 },
                wip: { sizeBytes: 9, sha256: WIP_SHA256 },
              },
            })
          );
      }
      order.push('final-snapshot');
      return { status: 'pending', accepted: true };
    });

    env = {
      DATABASE: createSqliteD1(sqlite),
      R2: { head: mocks.r2Head, delete: mocks.r2Delete },
      SESSION_SLEEP_AFTER_MS: '900000',
      SESSION_SLEEP_RETRY_DELAY_MS: '60000',
      SESSION_SLEEP_MAX_ATTEMPTS: '2',
      SESSION_SLEEP_SWEEP_BATCH_SIZE: '5',
      SESSION_SNAPSHOT_POLL_INTERVAL_MS: '1',
      SESSION_SNAPSHOT_REQUEST_TIMEOUT_MS: '1000',
      NODE_LIFECYCLE: {
        idFromName: vi.fn(() => 'node-do-id'),
        get: vi.fn(() => ({
          claimWorkspaceDeletionAttempt: async () => 'claimed',
          markIdle: mocks.markIdle,
          scheduleWorkspaceDeletion: mocks.scheduleWorkspaceDeletion,
        })),
      },
    } as unknown as Env;
  });

  afterEach(() => {
    sqlite.close();
    vi.useRealTimers();
  });

  it('ends a failed VM task with a verified snapshot and a conversation the resumer will wake', async () => {
    seedFailedTask('vm');

    await cleanupTerminalTaskResources(env, 'task-1', {
      status: 'failed',
      logContext: { source: 'task.callback' },
    });

    // Nothing destroyed at failure time: a snapshot-backed sleep is queued instead.
    expect(snapshotRow()).toMatchObject({
      status: 'pending',
      sleep_status: 'scheduled',
      sleep_after: START.toISOString(),
    });
    expect(mocks.failSession).not.toHaveBeenCalled();
    expect(mocks.cleanupTaskRun).not.toHaveBeenCalled();
    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();

    const sweep = await runSessionSleepSweep(env, START);

    expect(sweep).toMatchObject({ selected: 1, claimed: 1, slept: 1, failed: 0 });
    expect(snapshotRow()).toMatchObject({
      status: 'available',
      degradation: 'none',
      sleep_status: 'sleeping',
      sleeping_at: START.toISOString(),
      // Failed-task snapshots use the standard retention, nothing new.
      expires_at: new Date(START.getTime() + SNAPSHOT_TTL_MS).toISOString(),
      wip_r2_key: 'session-snapshots/chat-1/generation-final/wip.bundle',
    });
    expect(statusOf('workspaces', 'workspace-1')).toBe('sleeping');
    expect(statusOf('agent_sessions', 'agent-1')).toBe('sleeping');
    expect(projectDataStatus).toBe('sleeping');
    // The runtime is only stopped after the snapshot holding the work is verified.
    expect(order.indexOf('final-snapshot')).toBeLessThan(order.indexOf('project-data-sleep'));
    expect(order.indexOf('stop-workspace')).toBeLessThan(order.indexOf('project-data-sleep'));
    expect(mocks.failSession).not.toHaveBeenCalled();
    expect(mocks.persistMessage).not.toHaveBeenCalled();

    // Wakeable: the resumer's authorizing claim accepts it.
    const claim = await claimSessionSnapshotRecovery(drizzle(env.DATABASE, { schema }), env, {
      chatSessionId: 'chat-1',
      userId: 'user-1',
      taskId: 'recovery-task-1',
    });
    expect(claim).toEqual({ status: 'claimed', taskId: 'recovery-task-1' });
  });

  it.each(['vm', 'cf-container'] as const)(
    'keeps the failed %s workspace owned while capture is paused and the agent reports error',
    async (runtime) => {
      seedFailedTask(runtime);
      await cleanupTerminalTaskResources(env, 'task-1', { status: 'failed' });
      const captureImpl = mocks.hibernateAgentSessionOnNode.getMockImplementation()!;
      let resumeCapture!: () => void;
      let captureStarted!: () => void;
      const midpoint = new Promise<void>((resolve) => {
        captureStarted = resolve;
      });
      const release = new Promise<void>((resolve) => {
        resumeCapture = resolve;
      });
      mocks.hibernateAgentSessionOnNode.mockImplementationOnce(async (...args: unknown[]) => {
        captureStarted();
        await release;
        return captureImpl(...args);
      });
      const sleep = runSessionSleepSweep(env, START);
      await midpoint;
      expect(snapshotRow()).toMatchObject({ sleep_status: 'preparing' });
      // The error activity callback may commit while the VM capture is in flight.
      sqlite.prepare("UPDATE agent_sessions SET status = 'error' WHERE id = 'agent-1'").run();
      sqlite.prepare("UPDATE workspaces SET created_at = '2026-09-24T00:00:00.000Z'").run();
      sqlite
        .prepare("UPDATE tasks SET updated_at = '2026-09-24T00:00:00.000Z' WHERE id = 'task-1'")
        .run();
      const result = emptyResult();
      if (runtime === 'cf-container') {
        await sweepTerminalCfContainers(env, START, resolveCleanupConfig(env), result);
        expect(mocks.stopNodeResources).not.toHaveBeenCalled();
        expect(snapshotRow()).toMatchObject({ sleep_status: 'preparing' });
      }
      await sweepOrphanedWorkspaces(
        drizzle(env.DATABASE, { schema }),
        env,
        START,
        resolveCleanupConfig(env),
        result
      );
      expect(statusOf('workspaces', 'workspace-1')).toBe('running');
      expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
      expect(mocks.stopNodeResources).not.toHaveBeenCalled();
      resumeCapture();
      expect(await sleep).toMatchObject({ slept: 1, failed: 0 });
      expect(snapshotRow()).toMatchObject({
        sleep_status: 'sleeping',
        status: 'available',
        degradation: 'none',
      });
      expect(statusOf('workspaces', 'workspace-1')).toBe('sleeping');
      expect(order.indexOf('final-snapshot')).toBeLessThan(
        order.indexOf(runtime === 'vm' ? 'stop-workspace' : 'sleep-container')
      );
    }
  );

  it('sleeps a failed Instant (cf-container) task through the container sleep path', async () => {
    seedFailedTask('cf-container');

    await cleanupTerminalTaskResources(env, 'task-1', { status: 'failed' });
    const sweep = await runSessionSleepSweep(env, START);

    expect(sweep).toMatchObject({ claimed: 1, slept: 1 });
    expect(mocks.sleepVmAgentContainer).toHaveBeenCalledWith(env, 'node-1', {
      requestTimeoutMs: undefined,
    });
    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
    expect(statusOf('nodes', 'node-1')).toBe('sleeping');
    expect(snapshotRow()).toMatchObject({ status: 'available', sleep_status: 'sleeping' });
    expect(projectDataStatus).toBe('sleeping');
    expect(mocks.failSession).not.toHaveBeenCalled();
  });

  it('retains a failed task runtime when its final snapshot lacks the agent home', async () => {
    seedFailedTask('vm');
    capture = 'transcript-only';

    await cleanupTerminalTaskResources(env, 'task-1', { status: 'failed' });
    const sweep = await runSessionSleepSweep(env, START);

    expect(sweep).toMatchObject({ slept: 0, failed: 1 });
    expect(snapshotRow()).toMatchObject({
      status: 'degraded',
      degradation: 'transcript-only',
      sleep_status: 'failed',
    });
    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
    expect(statusOf('workspaces', 'workspace-1')).toBe('running');
    expect(mocks.persistMessage).not.toHaveBeenCalled();
    expect(mocks.failSession).not.toHaveBeenCalled();
  });

  it('refuses a legacy degraded Instant stopping claim during checked finalization', async () => {
    seedFailedTask('cf-container');
    await cleanupTerminalTaskResources(env, 'task-1', { status: 'failed' });
    sqlite
      .prepare(
        `UPDATE session_snapshots
         SET status = 'degraded', degradation = 'wip-skipped', manifest_r2_key = 'm.json',
             sleep_status = 'stopping', sleep_claim_id = 'container-claim', sleep_stopping_since = ?
         WHERE chat_session_id = 'chat-1'`
      )
      .run(START.toISOString());

    await expect(
      finalizeSessionSnapshotSleeping(
        drizzle(env.DATABASE, { schema }),
        env,
        'chat-1',
        'container-claim',
        START,
        {
          sleepWarning: 'Workspace slept with degraded snapshot (wip-skipped)',
          expectedGeneration: 'generation-final',
        }
      )
    ).resolves.toBe(false);

    expect(snapshotRow()).toMatchObject({ sleep_status: 'stopping', degradation: 'wip-skipped' });
    expect(mocks.persistMessage).not.toHaveBeenCalled();
    expect(mocks.failSession).not.toHaveBeenCalled();
  });

  it.each(['vm', 'cf-container'] as const)(
    'tears the %s runtime down and says so once preservation exhausts its retries',
    async (runtime) => {
      env.SESSION_SLEEP_FAILURE_MAX_ATTEMPTS = '2';
      seedFailedTask(runtime);
      mocks.hibernateAgentSessionOnNode.mockRejectedValue(new Error('VM agent unreachable'));

      await cleanupTerminalTaskResources(env, 'task-1', { status: 'failed' });
      const first = await runSessionSleepSweep(env, START);
      expect(first).toMatchObject({ claimed: 1, failed: 1 });
      // Full attempts remain: the failed task's runtime must still be preserved.
      expect(mocks.cleanupTaskRun).not.toHaveBeenCalled();
      expect(mocks.failSession).not.toHaveBeenCalled();

      const retryAt = new Date(START.getTime() + 60_000);
      vi.setSystemTime(retryAt);
      const second = await runSessionSleepSweep(env, retryAt);
      expect(second).toMatchObject({ claimed: 1, failed: 1, exhausted: 1 });
      // The episode left its full phase, but the fallback has not run yet.
      expect(mocks.cleanupTaskRun).not.toHaveBeenCalled();

      // Exhausted capture retries still remove idle compute without exact Git recovery.
      const fallbackAt = new Date(retryAt.getTime() + 60_000);
      vi.setSystemTime(fallbackAt);
      const third = await runSessionSleepSweep(env, fallbackAt);

      expect(third).toMatchObject({ fallbacks: 1, slept: 1, blocked: 0 });
      expect(mocks.hibernateAgentSessionOnNode).toHaveBeenCalledTimes(2);
      expect(snapshotRow()).toMatchObject({ sleep_status: 'sleeping', sleep_after: null });
      expect(mocks.persistMessage).toHaveBeenCalledTimes(2);
      expect(mocks.persistMessage.mock.calls[0]?.[4]).toContain('unpublished');
      expect(mocks.failSession).not.toHaveBeenCalled();
      if (runtime === 'cf-container') {
        // Physical release and accounting are committed by the owned Instant
        // finalizer. Generic cleanup could retire a same-ID successor after wake.
        expect(mocks.cleanupTaskRun).not.toHaveBeenCalled();
      } else {
        expect(mocks.cleanupTaskRun).toHaveBeenCalledWith('task-1', env, 2700000);
      }
      expect(statusOf('workspaces', 'workspace-1')).toBe('sleeping');
      const later = new Date(fallbackAt.getTime() + 10 * 60_000);
      expect(await runSessionSleepSweep(env, later)).toMatchObject({ selected: 0 });
    }
  );

  it('removes a legacy failed runtime at its spent attempt count without another capture', async () => {
    seedFailedTask('vm', 'completed');
    await cleanupTerminalTaskResources(env, 'task-1', { status: 'completed' });
    sqlite
      .prepare(
        `UPDATE session_snapshots SET sleep_status = 'failed', sleep_after = NULL,
      sleep_attempts = 9, sleep_episode_started_at = NULL, sleep_episode_failures = 0,
      sleep_fallback_json = NULL WHERE chat_session_id = 'chat-1'`
      )
      .run();

    const sweep = await runSessionSleepSweep(env, START);

    expect(sweep).toMatchObject({ fallbacks: 1, slept: 1 });
    expect(mocks.hibernateAgentSessionOnNode).not.toHaveBeenCalled();
    expect(mocks.stopWorkspaceOnNode).toHaveBeenCalledOnce();
    expect(snapshotRow()).toMatchObject({ sleep_status: 'sleeping' });
    const persisted = sqlite
      .prepare(
        `SELECT sleep_fallback_json FROM session_snapshots
      WHERE chat_session_id = 'chat-1'`
      )
      .get() as { sleep_fallback_json: string };
    expect(JSON.parse(persisted.sleep_fallback_json)).toMatchObject({
      outcome: 'slept',
      failedAttempts: 9,
      recoveryPoint: null,
    });
    expect(projectDataStatus).toBe('sleeping');
    expect(mocks.persistMessage.mock.calls[0]?.[4]).toContain('after 9 attempts');
  });

  it('gives a failure a real sleep attempt even after an earlier sleep spent its budget', async () => {
    // An earlier idle sleep of this still-running workspace exhausted its retries.
    // The failure must start its own episode; otherwise the sweep releases it on
    // sight and tears the runtime down without a single capture attempt.
    seedFailedTask('vm');
    sqlite
      .prepare(
        `INSERT INTO session_snapshots
           (id, project_id, workspace_id, user_id, chat_session_id, agent_session_id, runtime,
            status, degradation, manifest_r2_key, expires_at, sleep_status, sleep_after,
            sleep_attempts, recovery_attempts, created_at, updated_at)
         VALUES ('snapshot-1', 'project-1', 'workspace-1', 'user-1', 'chat-1', 'agent-1', 'vm',
                 'pending', 'none', 'session-snapshots/chat-1/old/manifest.json', ?, 'failed',
                 NULL, 2, 0, ?, ?)`
      )
      .run(
        new Date(START.getTime() + SNAPSHOT_TTL_MS).toISOString(),
        START.toISOString(),
        START.toISOString()
      );

    await cleanupTerminalTaskResources(env, 'task-1', { status: 'failed' });
    const sweep = await runSessionSleepSweep(env, START);

    expect(sweep).toMatchObject({ claimed: 1, slept: 1, exhausted: 0 });
    expect(order).toContain('final-snapshot');
    expect(snapshotRow()).toMatchObject({ status: 'available', sleep_status: 'sleeping' });
    // No release: nothing says the work was lost, and the session slept, not failed.
    expect(mocks.persistMessage).not.toHaveBeenCalled();
    expect(mocks.failSession).not.toHaveBeenCalled();
    expect(projectDataStatus).toBe('sleeping');
  });

  it('releases a queued preservation whose agent session errors before the sweep claims it', async () => {
    // A prompt timeout or unrecoverable crash: the VM agent posts the failure
    // callback and reports `error` activity back to back, and the error can land
    // second. The sleep path needs a resumable agent session, so the sweep would
    // otherwise defer this row forever.
    seedFailedTask('vm');
    await cleanupTerminalTaskResources(env, 'task-1', { status: 'failed' });
    expect(snapshotRow()).toMatchObject({ sleep_status: 'scheduled' });
    // The `error` activity fanout as production applies it
    // (`applyErrorFailureFanout`): agent session errored, ACP session failed, and
    // the chat session failed with it.
    sqlite.prepare(`UPDATE agent_sessions SET status = 'error' WHERE id = 'agent-1'`).run();
    projectDataStatus = 'failed';
    mocks.getSessionState.mockResolvedValue(null);
    const { sweep } = await sweepAndSettle(START);

    expect(sweep).toMatchObject({ claimed: 0, deferred: 1 });
    expect(mocks.hibernateAgentSessionOnNode).not.toHaveBeenCalled();
    expectWorkLossNotice('no_resumable_agent_session');
    expect(order.slice(-3)).toEqual(['system-notice', 'project-data-fail', 'task-cleanup']);
    expect(snapshotRow()).toMatchObject({ sleep_status: 'terminal_failed', sleep_after: null });

    // Bounded: the next sweep no longer selects it.
    const next = await runSessionSleepSweep(env, new Date(START.getTime() + 10 * 60_000));
    expect(next).toMatchObject({ selected: 0 });
  });

  it('removes a crash-looping idle runtime through background fallback at the selection-time ceiling', async () => {
    // Every stale re-claim spends the bounded budget. The fallback removes idle
    // compute in the background even when capture never produced a recovery point.
    seedFailedTask('vm');
    await cleanupTerminalTaskResources(env, 'task-1', { status: 'failed' });
    sqlite
      .prepare(
        `UPDATE session_snapshots
         SET sleep_status = 'preparing', sleep_attempts = 4, sleep_claim_id = 'crashed-claim',
             sleep_claimed_at = ?, sleep_episode_failures = 4, sleep_episode_started_at = ?
         WHERE chat_session_id = 'chat-1'`
      )
      .run(
        new Date(START.getTime() - 24 * 60 * 60 * 1000).toISOString(),
        new Date(START.getTime() - 25 * 60 * 60 * 1000).toISOString()
      );
    const { sweep, background } = await sweepAndSettle(START);

    expect(sweep).toMatchObject({ claimed: 0, fallbacks: 1, dispatched: 1 });
    expect(mocks.hibernateAgentSessionOnNode).not.toHaveBeenCalled();
    // The teardown is handed to waitUntil, not awaited inside the sweep.
    expect(background).toHaveLength(1);
    expect(mocks.persistMessage).toHaveBeenCalledTimes(2);
    expect(mocks.cleanupTaskRun).toHaveBeenCalledWith('task-1', env, 2700000);
    expect(snapshotRow()).toMatchObject({ sleep_status: 'sleeping' });
    expect(statusOf('workspaces', 'workspace-1')).toBe('sleeping');
  });

  it('does not exhaust a sleep episode a fresh failure restarted after selection', async () => {
    // A replayed failure callback resets the budget after selection but before
    // the fallback claims it. The fallback must recheck the newly claimed episode.
    seedFailedTask('vm');
    await cleanupTerminalTaskResources(env, 'task-1', { status: 'failed' });
    sqlite
      .prepare(
        `UPDATE session_snapshots
         SET sleep_status = 'preparing', sleep_attempts = 4, sleep_claim_id = 'crashed-claim',
             sleep_claimed_at = ?, sleep_episode_failures = 4
         WHERE chat_session_id = 'chat-1'`
      )
      .run(new Date(START.getTime() - 24 * 60 * 60 * 1000).toISOString());
    const interleave = interleaveBefore(FALLBACK_CLAIM_WRITE, () => {
      // What `queueFailedTaskSleepEpisode` writes for a replayed failure callback.
      sqlite
        .prepare(
          `UPDATE session_snapshots
           SET sleep_status = 'scheduled', sleep_after = ?, sleep_attempts = 0,
               sleep_claim_id = NULL, sleep_claimed_at = NULL,
               sleep_episode_failures = 0, sleep_episode_started_at = NULL
           WHERE chat_session_id = 'chat-1'`
        )
        .run(START.toISOString());
    });
    const { sweep, background } = await sweepAndSettle(START);

    expect(interleave.fired).toBe(true);
    expect(sweep).toMatchObject({ exhausted: 0 });
    expect(background).toHaveLength(1);
    expect(mocks.persistMessage).not.toHaveBeenCalled();
    expect(mocks.cleanupTaskRun).not.toHaveBeenCalled();
    expect(snapshotRow()).toMatchObject({
      sleep_status: 'scheduled',
      sleep_after: expect.any(String),
    });
    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
  });

  it('does not exhaust a stale claim whose owner moved it on after selection', async () => {
    // The slow owner starts stopping and renews its lease after selection.
    // The selected fallback must leave that current owner alone.
    seedFailedTask('vm');
    await cleanupTerminalTaskResources(env, 'task-1', { status: 'failed' });
    sqlite
      .prepare(
        `UPDATE session_snapshots
         SET sleep_status = 'preparing', sleep_attempts = 4, sleep_claim_id = 'slow-claim',
             sleep_claimed_at = ?, sleep_episode_failures = 4
         WHERE chat_session_id = 'chat-1'`
      )
      .run(new Date(START.getTime() - 24 * HOUR).toISOString());
    const interleave = interleaveBefore(FALLBACK_CLAIM_WRITE, () => {
      sqlite
        .prepare(
          `UPDATE session_snapshots SET sleep_status = 'stopping', sleep_after = NULL, sleep_stopping_since = ?, sleep_claimed_at = ?
           WHERE chat_session_id = 'chat-1'`
        )
        .run(START.toISOString(), START.toISOString());
    });
    const { sweep } = await sweepAndSettle(START);

    expect(interleave.fired).toBe(true);
    expect(sweep).toMatchObject({ exhausted: 0 });
    expect(mocks.persistMessage).not.toHaveBeenCalled();
    expect(mocks.cleanupTaskRun).not.toHaveBeenCalled();
    expect(snapshotRow()).toMatchObject({ sleep_status: 'stopping' });
  });

  it.each([
    // The woken agent has not reported yet: only the wake itself dates the episode.
    ['before its agent has reported', () => null],
    [
      'while its agent works on the follow-up',
      (wokeAt: number) => ({
        activity: 'prompting',
        activityAt: wokeAt + 60_000,
        promptStartedAt: wokeAt,
      }),
    ],
  ])('keeps a woken Instant conversation %s, however old the failure', async (_label, state) => {
    // An Instant conversation wakes in place under the same failed task
    // (`commitContainerWake`), and the sweep re-queues its sleep straight away.
    // Measured from the failure, the maximum wait would tear the woken
    // conversation down.
    const wokeAt = new Date(START.getTime() + HOUR);
    await wakeOldInstantFailure(wokeAt);
    mocks.getSessionState.mockResolvedValue(state(wokeAt.getTime()));
    const later = new Date(wokeAt.getTime() + 5 * 60_000);
    vi.setSystemTime(later);
    const { sweep } = await sweepAndSettle(later);

    expect(sweep).toMatchObject({ reconciled: 1, claimed: 0, deferred: 1 });
    expect(mocks.persistMessage).not.toHaveBeenCalled();
    expect(mocks.failSession).not.toHaveBeenCalled();
    expect(mocks.cleanupTaskRun).not.toHaveBeenCalled();
    expect(snapshotRow()).toMatchObject({ sleep_status: 'scheduled', sleeping_at: null });
  });

  it('bounds a hung turn on a woken Instant conversation however often messages arrive', async () => {
    // Every delivery attempt to an Instant session re-runs the in-place wake writer
    // (`commitContainerWake`), even while its agent is busy. Only the real wake may
    // date the episode, or a hung turn that keeps receiving messages never ends.
    const wokeAt = new Date(START.getTime() + HOUR);
    await wakeOldInstantFailure(wokeAt);

    // The follow-up's turn never ends but keeps producing work, so its drain never
    // closes; a queued message is retried against the busy container just before the
    // sweep runs. (A turn that only re-reports ages out and sleeps instead.)
    const later = new Date(wokeAt.getTime() + 9 * HOUR);
    mocks.getSessionState.mockResolvedValue({
      activity: 'prompting',
      activityAt: later.getTime() - 60_000,
      workAt: later.getTime() - 60_000,
      promptStartedAt: wokeAt.getTime(),
    });
    vi.setSystemTime(new Date(later.getTime() - 60_000));
    await markSessionSnapshotAwakeInPlace(env, 'chat-1', 'task-1', 'workspace-1');
    vi.setSystemTime(later);
    const { sweep } = await sweepAndSettle(later);

    expect(sweep).toMatchObject({ claimed: 0, deferred: 1 });
    expectWorkLossNotice('preservation_timed_out');
    expect(mocks.cleanupTaskRun).toHaveBeenCalledWith('task-1', env);
  });

  it('restarts the maximum wait for each turn on a live failed conversation', async () => {
    // Never slept: the user kept the failed conversation busy for hours. Each new
    // turn is fresh work, not a hung one.
    seedFailedTask('vm', 'failed', new Date(START.getTime() - 9 * HOUR).toISOString());
    mocks.getSessionState.mockResolvedValue({
      activity: 'prompting',
      activityAt: START.getTime() - 30_000,
      promptStartedAt: START.getTime() - 10 * 60_000,
    });
    await cleanupTerminalTaskResources(env, 'task-1', { status: 'failed' });
    const { sweep } = await sweepAndSettle(START);

    expect(sweep).toMatchObject({ claimed: 0, deferred: 1 });
    expect(mocks.persistMessage).not.toHaveBeenCalled();
    expect(mocks.cleanupTaskRun).not.toHaveBeenCalled();
    expect(snapshotRow()).toMatchObject({ sleep_status: 'scheduled' });
  });

  it('still reaches the maximum wait when the sweep keeps failing to check eligibility', async () => {
    // Rule 47: a candidate that throws every sweep is deferred without spending an
    // attempt, so the catch branch needs the same escape as any other deferral.
    env.FAILED_TASK_PRESERVATION_MAX_WAIT_MS = String(HOUR);
    seedFailedTask('vm', 'failed', new Date(START.getTime() - 61 * 60_000).toISOString());
    await cleanupTerminalTaskResources(env, 'task-1', { status: 'failed' });
    const base = env.DATABASE;
    env = {
      ...env,
      DATABASE: {
        ...base,
        prepare: (query: string) => {
          // The sweep's eligibility read: the only statement selecting provider_limit_wait_json.
          if (/"provider_limit_wait_json"/i.test(query) && /from "workspaces"/i.test(query)) {
            throw new Error('D1_ERROR: overloaded');
          }
          return base.prepare(query);
        },
      } as unknown as D1Database,
    } as Env;
    const { sweep } = await sweepAndSettle(START);

    expect(sweep).toMatchObject({ claimed: 0, failed: 1 });
    expectWorkLossNotice('preservation_timed_out');
    expect(mocks.cleanupTaskRun).toHaveBeenCalledWith('task-1', env);
    expect(snapshotRow()).toMatchObject({ sleep_status: 'terminal_failed' });
  });

  it('defers a failed task whose agent is still working, without spending its attempts', async () => {
    // The agent kept working after the failure. Sleeping it mid-turn would abort on
    // the next activity change (`sleepWorkspaceSession`) and burn the retry budget,
    // leaving an unwakeable capture: the drain follows activity, as for completed.
    seedFailedTask('vm', 'failed', new Date(START.getTime() - 20 * 60_000).toISOString());
    mocks.getSessionState.mockResolvedValue({
      activity: 'prompting',
      activityAt: START.getTime() - 60_000,
    });

    await cleanupTerminalTaskResources(env, 'task-1', { status: 'failed' });
    const sweep = await runSessionSleepSweep(env, START);

    expect(sweep).toMatchObject({ claimed: 0, deferred: 1 });
    expect(mocks.hibernateAgentSessionOnNode).not.toHaveBeenCalled();
    expect(mocks.persistMessage).not.toHaveBeenCalled();
    // Re-armed for the end of the drain the working agent holds open.
    const drainEnd = new Date(START.getTime() - 60_000 + 900_000);
    expect(
      sqlite
        .prepare(
          `SELECT sleep_status, sleep_after, sleep_attempts FROM session_snapshots
           WHERE chat_session_id = 'chat-1'`
        )
        .get()
    ).toEqual({
      sleep_status: 'scheduled',
      sleep_after: drainEnd.toISOString(),
      sleep_attempts: 0,
    });

    // Once the turn ends, the sweep that comes due keeps the work.
    mocks.getSessionState.mockResolvedValue({ activity: 'idle', activityAt: START.getTime() });
    vi.setSystemTime(drainEnd);
    const next = await runSessionSleepSweep(env, drainEnd);
    expect(next).toMatchObject({ claimed: 1, slept: 1 });
    expect(snapshotRow()).toMatchObject({ status: 'available', sleep_status: 'sleeping' });
  });

  it('releases a preservation still waiting on a turn after the maximum wait', async () => {
    // Rule 47: a turn that never ends defers without spending an attempt, so only
    // the maximum wait bounds it. Driven through the real sweep's deferral branch.
    env.FAILED_TASK_PRESERVATION_MAX_WAIT_MS = String(60 * 60_000);
    seedFailedTask('vm', 'failed', new Date(START.getTime() - 61 * 60_000).toISOString());
    // One turn, open since before the failure, still producing work every minute. A
    // turn that only re-reports ages out instead (next test).
    mocks.getSessionState.mockResolvedValue({
      activity: 'prompting',
      activityAt: START.getTime() - 60_000,
      workAt: START.getTime() - 60_000,
      promptStartedAt: START.getTime() - 2 * HOUR,
    });
    await cleanupTerminalTaskResources(env, 'task-1', { status: 'failed' });
    const { sweep } = await sweepAndSettle(START);

    expect(sweep).toMatchObject({ claimed: 0, deferred: 1 });
    expectWorkLossNotice('preservation_timed_out');
    expect(order.slice(-3)).toEqual(['system-notice', 'project-data-fail', 'task-cleanup']);
    expect(snapshotRow()).toMatchObject({ sleep_status: 'terminal_failed', sleep_after: null });
    const next = await runSessionSleepSweep(env, new Date(START.getTime() + 10 * 60_000));
    expect(next).toMatchObject({ selected: 0 });
  });

  it('sleeps a failed task whose hung turn only re-reports, keeping its work', async () => {
    // Production 2026-11-03: a turn that never returns re-reports `prompting` every
    // minute, which moves `activityAt` but not the work clock. The drain ends 15 min
    // after the last real work and the session sleeps with its snapshot, instead of
    // waiting out the maximum wait and losing the work.
    seedFailedTask('vm', 'failed', new Date(START.getTime() - 20 * 60_000).toISOString());
    mocks.getSessionState.mockResolvedValue({
      activity: 'prompting',
      activityAt: START.getTime() - 30_000,
      workAt: START.getTime() - 25 * 60_000,
      promptStartedAt: START.getTime() - 25 * 60_000,
    });

    await cleanupTerminalTaskResources(env, 'task-1', { status: 'failed' });
    const sweep = await runSessionSleepSweep(env, START);

    expect(sweep).toMatchObject({ claimed: 1, slept: 1, deferred: 0 });
    expect(snapshotRow()).toMatchObject({ status: 'available', sleep_status: 'sleeping' });
    expect(mocks.persistMessage).not.toHaveBeenCalled();
  });

  it('sleeps a completed task whose hung turn keeps re-reporting through the real ProjectData writer', async () => {
    // Production 2026-11-03 (node 01M6EHBZ85GDPDQS5JSAYCKF4Z): the turn that called
    // complete_task never returned, and the VM re-reported `prompting` every minute for
    // 13 h. Session state here is the real ProjectData writer and reader; a re-report
    // lands before EVERY read, including the sleep's own mid-capture re-checks.
    const projectDataDb = new Database(':memory:');
    const projectDataSql = createSqlStorage(projectDataDb);
    runMigrations(projectDataSql);
    const turnStartedAt = START.getTime() - 25 * 60_000;
    let reportAt = turnStartedAt;
    const reReport = () =>
      upsertActivityState(projectDataSql, 'agent-1', {
        activity: 'prompting',
        observedAt: reportAt,
        now: reportAt,
        promptStartedAt: turnStartedAt,
        runtimeWorkState: 'inactive',
        runtimeWorkCount: 0,
        runtimeWorkSource: 'claude-background-tasks',
      });
    expect(reReport()).toBe('work_edge');
    while (reportAt < START.getTime() - 60_000) {
      reportAt += 60_000;
      expect(reReport()).toBe('same_turn_rereport');
    }
    mocks.getSessionState.mockImplementation(async () => {
      reportAt += 1_000;
      reReport();
      return readProjectDataSessionState(projectDataSql, 'agent-1');
    });
    seedFailedTask('vm', 'completed', new Date(START.getTime() - 20 * 60_000).toISOString());

    await cleanupTerminalTaskResources(env, 'task-1', { status: 'completed' });
    const sweep = await runSessionSleepSweep(env, START);

    // Liveness: the reader really was consulted, more than once (eligibility plus the
    // sleep's re-checks), and each read saw a fresher last-report clock.
    expect(mocks.getSessionState.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(sweep).toMatchObject({ claimed: 1, slept: 1, deferred: 0 });
    expect(mocks.hibernateAgentSessionOnNode).toHaveBeenCalled();
    expect(snapshotRow()).toMatchObject({ status: 'available', sleep_status: 'sleeping' });
    projectDataDb.close();
  });

  it('keeps a completed task whose agent still persists work draining (control)', async () => {
    seedFailedTask('vm', 'completed', new Date(START.getTime() - 20 * 60_000).toISOString());
    mocks.getSessionState.mockResolvedValue({
      activity: 'prompting',
      activityAt: START.getTime() - 60_000,
      workAt: START.getTime() - 60_000,
      promptStartedAt: START.getTime() - 25 * 60_000,
    });

    await cleanupTerminalTaskResources(env, 'task-1', { status: 'completed' });
    const sweep = await runSessionSleepSweep(env, START);

    expect(sweep).toMatchObject({ claimed: 0, deferred: 1 });
    expect(mocks.hibernateAgentSessionOnNode).not.toHaveBeenCalled();
  });

  it('removes an exhausted completed-task runtime while retaining its transcript', async () => {
    // Completed tasks use the same bounded teardown policy without losing chat.
    env.SESSION_SLEEP_FAILURE_MAX_ATTEMPTS = '2';
    seedFailedTask('vm', 'completed');
    mocks.hibernateAgentSessionOnNode.mockRejectedValue(new Error('VM agent unreachable'));

    await cleanupTerminalTaskResources(env, 'task-1', { status: 'completed' });
    await runSessionSleepSweep(env, START);
    const retryAt = new Date(START.getTime() + 60_000);
    vi.setSystemTime(retryAt);
    await runSessionSleepSweep(env, retryAt);
    const fallbackAt = new Date(retryAt.getTime() + 60_000);
    vi.setSystemTime(fallbackAt);
    const third = await runSessionSleepSweep(env, fallbackAt);

    expect(third).toMatchObject({ fallbacks: 1, slept: 1, blocked: 0 });
    expect(snapshotRow()).toMatchObject({ sleep_status: 'sleeping', sleep_after: null });
    expect(mocks.persistMessage).toHaveBeenCalledTimes(1);
    expect(mocks.persistMessage.mock.calls[0]?.[4]).toContain('unpublished');
    expect(mocks.failSession).not.toHaveBeenCalled();
    expect(mocks.cleanupTaskRun).toHaveBeenCalledWith('task-1', env, 2700000);
    expect(mocks.stopWorkspaceOnNode).toHaveBeenCalledWith(
      'node-1',
      'workspace-1',
      env,
      'user-1',
      expect.objectContaining({ expectedEvictionGeneration: '' })
    );
    expect(statusOf('workspaces', 'workspace-1')).toBe('sleeping');
    expect(projectDataStatus).toBe('sleeping');
  });

  it('retains failed-task resources when Archive cannot establish exact deletion identity', async () => {
    // Legacy nodes without incarnation/generation cannot authorize physical teardown.
    seedFailedTask('vm');

    await expect(
      cleanupTerminalTaskResources(env, 'task-1', {
        status: 'failed',
        destructiveSessionEnd: true,
        requiredUserId: 'user-1',
      })
    ).rejects.toThrow('Session archive cleanup is pending');

    expect(snapshotRow()).toBeUndefined();
    expect(mocks.failSession).not.toHaveBeenCalled();
    expect(mocks.cleanupTaskRun).not.toHaveBeenCalled();
    expect(sqlite.prepare("SELECT status FROM nodes WHERE id = 'node-1'").pluck().get()).toBe(
      'running'
    );
    expect(order).toEqual([]);
  });
});
