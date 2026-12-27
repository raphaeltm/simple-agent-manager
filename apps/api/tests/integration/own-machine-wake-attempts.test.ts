/**
 * A chat asleep on the person's own machine, woken while that machine is off.
 *
 * Found on staging (2026-12-26, PR #3290): the one message retried until the three wake attempts
 * were spent, so after its owner had turned the machine on, as the chat said to, the next message
 * was refused with "SAM spent the wake retry budget". These tests send messages through the real
 * delivery adapter and the real claim, and end each wake the way the TaskRunner does.
 */
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../src/db/schema';
import { noAvailableMachineError } from '../../src/durable-objects/task-runner/machine-pool-error';
import type { TaskRunnerState } from '../../src/durable-objects/task-runner/types';
import type { Env } from '../../src/env';
import { returnFailedWakeToSleep } from '../../src/services/session-recovery-failure';
import { failSessionSnapshotRecovery } from '../../src/services/session-snapshots';
import { DefaultVmPromptDeliveryAdapter } from '../../src/services/vm-prompt-delivery-adapter';
import { createAllSchemaTables } from '../helpers/sqlite-d1';
import {
  createEvictionEnv,
  pickEvictionPools,
  seedEvictionOwnerAndNode,
} from '../helpers/workspace-eviction-route-harness';

vi.mock('../../src/services/project-data', () => ({
  getSession: vi.fn(async () => ({
    status: 'sleeping',
    workspaceId: 'workspace-1',
    taskId: 'task-1',
  })),
  recordActivityEvent: vi.fn(async () => undefined),
}));
vi.mock('../../src/services/task-runner-do', () => ({
  ensureTaskRunnerStarted: vi.fn(async () => false),
  startTaskRunnerDO: vi.fn(async () => undefined),
}));

let sqlite: Database.Database;
let env: Env;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-26T23:11:00.000Z') });
  sqlite = new Database(':memory:');
  createAllSchemaTables(sqlite, schema);
  seedEvictionOwnerAndNode(sqlite);
  env = createEvictionEnv(sqlite);
  await pickEvictionPools(env);
  sqlite.exec(`
    INSERT INTO workspaces (id,user_id,project_id,node_id,chat_session_id,status,branch,vm_size,
      vm_location,workspace_profile,runtime_deletion_confirmed_at,created_at,updated_at)
    VALUES ('workspace-1','user-1','project-1','node-1','chat-1','deleted','main','small',
      'nbg1','lightweight',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
    INSERT INTO tasks (id,project_id,user_id,chat_session_id,workspace_id,title,status,
      task_mode,triggered_by,created_by,placement_explanation_json,created_at,updated_at)
    VALUES ('task-1','project-1','user-1','chat-1','workspace-1','Sleeping','sleeping',
      'conversation','mcp','user-1','{"kind":"direct_placement","explicitVmLocation":false}',
      CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
    INSERT INTO session_snapshots (id,project_id,workspace_id,node_id,user_id,chat_session_id,
      runtime,status,degradation,manifest_r2_key,manifest_json,expires_at,sleeping_at,sleep_status,
      recovery_attempts,created_at,updated_at)
    VALUES ('snapshot-1','project-1','workspace-1','node-1','user-1','chat-1','vm','available','none',
      'snapshot/manifest.json','{}','2099-01-01T00:00:00.000Z',CURRENT_TIMESTAMP,'sleeping',
      0,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
  `);
});
afterEach(() => {
  vi.useRealTimers();
  sqlite.close();
});

/** A message sent now; `deliver` is one pass of the queue over it. */
function sendMessage() {
  vi.advanceTimersByTime(1_000);
  const message = { targetSessionId: 'chat-1', sourceKind: 'human', createdAt: Date.now() };
  return {
    deliver: () => {
      vi.advanceTimersByTime(1_000);
      return new DefaultVmPromptDeliveryAdapter(env).submit({
        projectId: 'project-1',
        claim: { message },
        allowLegacyVm: false,
        requestTimeoutMs: 1_000,
      } as never);
    },
  };
}

function snapshot() {
  return sqlite
    .prepare(
      `SELECT recovery_status, recovery_attempts, recovery_attempt_id, recovery_error
         FROM session_snapshots`
    )
    .get() as {
    recovery_status: string;
    recovery_attempts: number;
    recovery_attempt_id: string;
    recovery_error: string | null;
  };
}

/** The wake fails, as `failTask` records it. */
async function wakeFails(errorMessage: string) {
  vi.advanceTimersByTime(1_000);
  const attempt = snapshot();
  expect(attempt.recovery_status).toBe('waking');
  expect(
    await returnFailedWakeToSleep(env.DATABASE, {
      taskId: 'task-1',
      projectId: 'project-1',
      chatSessionId: 'chat-1',
      recoveryAttemptId: attempt.recovery_attempt_id,
      errorMessage,
    })
  ).toBe(true);
  await failSessionSnapshotRecovery(
    drizzle(env.DATABASE, { schema }),
    env,
    'chat-1',
    'task-1',
    errorMessage,
    attempt.recovery_attempt_id
  );
}

const WAKING = { kind: 'retry', error: expect.stringContaining('Session is waking') };

const machineIsOff = () =>
  noAvailableMachineError(
    { config: { capacityPoolSelection: { scope: 'project' } }, stepResults: {} } as TaskRunnerState,
    false
  ).message;

describe("waking a chat whose person's own machine is off", () => {
  it('tries once per message, and tries again for every new message', async () => {
    // More rounds than the three attempts a burst allows.
    for (let round = 0; round < 5; round += 1) {
      const message = sendMessage();
      expect(await message.deliver()).toMatchObject(WAKING);
      await wakeFails(machineIsOff());

      expect(await message.deliver()).toMatchObject({
        kind: 'failed',
        reason: 'wake_refused',
        error: expect.stringContaining('Check that it is on'),
      });
      // The refusal keeps the failure's own words for the chat's page.
      expect(snapshot()).toMatchObject({
        recovery_status: 'failed',
        recovery_attempts: 1,
        recovery_error: machineIsOff(),
      });
    }
  });

  it('gives up at once on a message that was already waiting when the wake failed', async () => {
    const first = sendMessage();
    const second = sendMessage();
    expect(await first.deliver()).toMatchObject(WAKING);
    await wakeFails(machineIsOff());

    expect(await second.deliver()).toMatchObject({ kind: 'failed', reason: 'wake_refused' });
  });

  it('control: another failure is retried, and still spends the attempts for later messages', async () => {
    const message = sendMessage();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await message.deliver()).toMatchObject(WAKING);
      await wakeFails('hetzner API error (412): error during placement');
    }

    expect(await message.deliver()).toMatchObject({
      kind: 'failed',
      error: expect.stringContaining('recovery_attempts_exhausted'),
    });
    expect(await sendMessage().deliver()).toMatchObject({
      kind: 'failed',
      error: expect.stringContaining('recovery_attempts_exhausted'),
    });
  });
});
