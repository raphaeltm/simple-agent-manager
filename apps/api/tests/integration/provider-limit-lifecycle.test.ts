/**
 * A slept VM task is woken by its own scheduled message and by an event it subscribed to.
 * Each case starts awake, sleeps through the real VM teardown (D1) and the real ProjectData
 * session transition, then fires through the production schedule or event-wake code and the
 * durable prompt-delivery alarm into the real VM delivery adapter. Only the wake itself
 * (`ensureSessionRecovery`) is a boundary: delivery must ask it to wake this chat with the
 * authority the wake carries. `eviction-recovery-prompt.test.ts` runs the real wake from a
 * queued-message delivery down to the TaskRunner start it requests.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  createAttentionMarker,
  listActiveAttentionMarkers,
  resolveAttentionMarkers,
} from '@simple-agent-manager/project-data/internal/do/attention';
import {
  acceptPromptDelivery,
  type DurabilityFoundationHooks,
  processPromptDeliveryAlarm,
} from '@simple-agent-manager/project-data/internal/do/durability-foundation';
import { resolveDurableExecutionConfig } from '@simple-agent-manager/project-data/internal/do/durable-execution-config';
import { persistMessage } from '@simple-agent-manager/project-data/internal/do/messages';
import {
  OWNER_ONLY_SCHEDULE,
  requireScheduleAction,
} from '@simple-agent-manager/project-data/internal/do/project-event-schedules-authority';
import { runScheduleAlarm } from '@simple-agent-manager/project-data/internal/do/project-event-schedules-runner';
import {
  cancelSchedule,
  createSchedule,
  getSchedule,
} from '@simple-agent-manager/project-data/internal/do/project-event-schedules-storage';
import { admitProjectEvent } from '@simple-agent-manager/project-data/internal/do/project-events';
import { syncProviderLimitAttention } from '@simple-agent-manager/project-data/internal/do/provider-limit-attention';
import { applySessionWakeReady } from '@simple-agent-manager/project-data/internal/do/session-wake-ready';
import type { ProjectScheduledAction } from '@simple-agent-manager/shared';
import type Database from 'better-sqlite3';
import { getTableName, is } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { SQLiteTable } from 'drizzle-orm/sqlite-core';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../src/db/schema';
import type { Env } from '../../src/env';
import { AppError } from '../../src/middleware/error';
import { inboxErrorsPort } from '../../src/project-data-ports/inbox-errors';
import { taskCallbackRoute } from '../../src/routes/tasks/callback';
import { providerLimitResumeRoutes } from '../../src/routes/tasks/provider-limit-resume';
import { runSessionSleepSweep } from '../../src/scheduled/session-sleep';
import {
  __resetAdminSettingsCacheForTest,
  updateAdminSettings,
} from '../../src/services/admin-settings';
import { fileTaskFailure, runInboxSystemErrorSweep } from '../../src/services/inbox/system-errors';
import { preserveProviderLimitWait } from '../../src/services/provider-limit-reconciliation';
import {
  queueWorkspaceSessionSleep,
  sleepWorkspaceSession,
} from '../../src/services/session-sleep';
import { markTaskFailedIfNonTerminal } from '../../src/services/task-failure';
import { ensurePoolsWithStarterMachines } from '../helpers/capacity-pool-picks';
import { createSleepProjectDataFixture } from '../helpers/session-sleep-project-data-fixture';
import { applySqliteMigration, createMemoryKv, createSchemaTables } from '../helpers/sqlite-d1';

vi.mock('../../src/services/jwt', () => ({
  verifyCallbackToken: vi.fn(async () => ({ workspace: 'workspace-1', scope: 'workspace' })),
}));

const recovery = vi.hoisted(() => ({ ensure: vi.fn(), report: vi.fn(), start: vi.fn() }));
vi.mock('../../src/middleware/auth', () => ({
  getUserId: () => 'user-1',
  requireAuth: () => async (_c: unknown, next: () => Promise<void>) => next(),
  requireApproved: () => async (_c: unknown, next: () => Promise<void>) => next(),
}));
vi.mock('../../src/services/task-runner-do', () => ({
  startTaskRunnerDO: (...args: unknown[]) => recovery.start(...args),
  ensureTaskRunnerStarted: vi.fn(async () => false),
}));
vi.mock('../../src/services/session-recovery', () => ({
  ensureSessionRecovery: recovery.ensure,
  reportSessionRecoveryRefusal: recovery.report,
}));

const {
  sleepBoundaryMocks: mocks,
  createSessionSleepFixture,
  SLEEP_START: START,
} = await vi.hoisted(() => import('../helpers/session-sleep-fixture'));

const PROJECT = 'project-1';
const USER = 'user-1';
const CHAT = 'chat-1';
const TASK = 'task-1';
const MINUTE = 60_000;
const recorded = JSON.parse(
  readFileSync(
    resolve(process.cwd(), '../../tests/fixtures/provider-limit-rejections.json'),
    'utf8'
  )
) as { cases: Array<{ name: string; callback: Record<string, unknown> }> };
const producedCallbacks: Array<{ name: string; callback: Record<string, unknown> }> = process.env
  .TEST_PROVIDER_LIMIT_CALLBACK_OUTPUT
  ? JSON.parse(readFileSync(process.env.TEST_PROVIDER_LIMIT_CALLBACK_OUTPUT, 'utf8'))
  : recorded.cases;

describe('provider-limit callback reaches the durable scheduled VM wake', () => {
  let fixture: ReturnType<typeof createSessionSleepFixture>;
  let d1: Database.Database;
  let env: Env;
  let doDb: Database.Database;
  let sql: SqlStorage;
  let hooks: DurabilityFoundationHooks;
  let deliveries: Promise<unknown>[];
  let assertSleeping: () => void;

  beforeEach(() => {
    fixture = createSessionSleepFixture('in_progress', () => ({
      activity: 'idle',
      activityAt: START.getTime(),
    }));
    ({ sqlite: d1, env } = fixture);
    Object.assign(env, {
      KV: createMemoryKv(),
      DURABLE_PROMPT_DELIVERY_ENABLED: 'true',
      PROJECT_EVENT_WAKE_ENABLED: 'true',
    });
    createSchemaTables(d1, [
      schema.users,
      schema.platformSettings,
      schema.platformCredentials,
      schema.taskDependencies,
      schema.credentialLimitWindows,
      schema.projectEventSourceOutbox,
    ]);
    d1.exec(
      readFileSync(
        new URL('../../src/db/migrations/0196_admin_settings.sql', import.meta.url),
        'utf8'
      )
    );
    __resetAdminSettingsCacheForTest();
    d1.exec(
      'CREATE UNIQUE INDEX quota_key ON credential_limit_windows(project_id,credential_reference,window_type)'
    );
    ({ doDb, sql, hooks, deliveries, assertSleeping } = createSleepProjectDataFixture(d1, mocks, {
      projectId: PROJECT,
      userId: USER,
      chatId: CHAT,
      taskId: TASK,
      startedAt: START,
    }));
    mocks.syncProviderLimitAttention.mockImplementation(
      async (_env, projectId, taskId, sessionId) =>
        syncProviderLimitAttention(sql, env.DATABASE, { projectId, taskId, sessionId })
    );
    mocks.listActiveAttentionMarkers.mockImplementation(async (_env, _project, session) =>
      listActiveAttentionMarkers(sql, session)
    );
    mocks.createAttentionMarker.mockImplementation(async (_env, _project, options) =>
      createAttentionMarker(sql, options)
    );
    mocks.resolveSessionAttentionMarkers.mockImplementation(
      async (_env, _project, session, message, actor, reason) =>
        resolveAttentionMarkers(sql, session, message, actor, reason)
    );
    recovery.ensure.mockResolvedValue({ status: 'waking', taskId: TASK });

    d1.prepare(
      "UPDATE agent_sessions SET agent_credential_generation=1,agent_credential_source='user',agent_provider_mode='subscription',agent_credential_reference = ? WHERE id = ?"
    ).run('cc_credentials:provider-1', 'agent-1');
    mocks.persistMessage.mockImplementation(
      (
        _env: Env,
        _project: string,
        chat: string,
        role: string,
        content: string,
        meta: null,
        id: string
      ) => Promise.resolve(persistMessage(sql, env as never, chat, role, content, meta, id).id)
    );
    mocks.createProjectSchedule.mockImplementation(
      async (
        _env: Env,
        _project: string,
        input: { userId: string; creatorChatSessionId: string; request: unknown }
      ) => {
        const request = input.request as { action: ProjectScheduledAction };
        await requireScheduleAction(
          sql,
          env as never,
          PROJECT,
          input.userId,
          request.action,
          OWNER_ONLY_SCHEDULE
        );
        return createSchedule(
          sql,
          env as never,
          PROJECT,
          { userId: input.userId, chatSessionId: input.creatorChatSessionId },
          input.request,
          Date.now()
        );
      }
    );
    mocks.getProjectSchedule.mockImplementation(
      async (_env: Env, _project: string, input: { id: string }) =>
        getSchedule(sql, PROJECT, input.id)
    );
    mocks.mutateProjectSchedule.mockImplementation(
      async (_env: Env, _project: string, input: { id: string; request: unknown }) =>
        cancelSchedule(sql, env as never, PROJECT, input.id, input.request, Date.now())
    );
    mocks.admitProjectEvent.mockImplementation(
      async (_env: Env, _project: string, input: Parameters<typeof admitProjectEvent>[3]) =>
        admitProjectEvent(sql, env as never, PROJECT, { ...input, projectId: PROJECT })
    );
  });

  afterEach(() => {
    doDb.close();
    fixture.dispose();
  });

  async function callback(body: Record<string, unknown>) {
    const app = new Hono<{ Bindings: Env }>();
    app.onError((error, c) =>
      error instanceof AppError
        ? c.json(error.toJSON(), error.statusCode)
        : c.json({ error: String(error) }, 500)
    );
    app.route('/api/projects', taskCallbackRoute);
    return app.request(
      `/api/projects/${PROJECT}/tasks/${TASK}/status/callback`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test-workspace-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      },
      env,
      { waitUntil: (p) => deliveries.push(p), passThroughOnException: () => {} }
    );
  }

  it('retires accepted prompts before a public VM cancellation callback publishes terminal state', async () => {
    d1.prepare(
      `UPDATE session_snapshots SET recovery_status='waking', recovery_task_id=?,
      recovery_attempt_id='callback-cancel-attempt' WHERE chat_session_id=?`
    ).run(TASK, CHAT);
    const retire = mocks.cancelUnissuedSessionPrompts.mockImplementationOnce(async () => {
      expect(d1.prepare('SELECT status FROM tasks WHERE id=?').pluck().get(TASK)).toBe(
        'in_progress'
      );
      expect(
        d1
          .prepare('SELECT recovery_attempt_id FROM session_snapshots WHERE chat_session_id=?')
          .pluck()
          .get(CHAT)
      ).toBe('callback-cancel-attempt');
      return { matched: true, cancelled: 1 };
    });
    const response = await callback({ toStatus: 'cancelled', reason: 'VM observed cancellation' });
    expect(response.status, await response.text()).toBe(200);
    expect(retire).toHaveBeenCalledWith(env, PROJECT, CHAT, TASK);
    expect(d1.prepare('SELECT status FROM tasks WHERE id=?').pluck().get(TASK)).toBe('cancelled');
    expect(
      d1
        .prepare('SELECT recovery_attempt_id FROM session_snapshots WHERE chat_session_id=?')
        .pluck()
        .get(CHAT)
    ).toBeNull();
  });

  /** Distinct rejected prompts, each after the previous wait's retry time (4 exhaust the budget). */
  async function rejectDistinctIncidents(agentPrefix: string, afterEach?: () => void) {
    for (let incident = 0; incident < 4; incident++) {
      if (incident) {
        const row = d1
          .prepare('SELECT provider_limit_wait_json AS value FROM tasks WHERE id=?')
          .get(TASK) as { value: string };
        vi.setSystemTime(JSON.parse(row.value).nextRetryAt + 1);
        d1.prepare('UPDATE agent_sessions SET id=?').run(`${agentPrefix}-${incident}`);
      }
      expect(
        (await callback({ toStatus: 'failed', errorMessage: 'provider_limit_reached' })).status
      ).toBe(200);
      afterEach?.();
    }
  }

  /** The inbox tables (shipped migrations), the owner as an active member, a notification spy. */
  function seedInboxOwner() {
    for (const file of ['0245_asks.sql', '0247_asks_questions.sql', '0248_asks_system_errors.sql'])
      applySqliteMigration(d1, new URL(`../../src/db/migrations/${file}`, import.meta.url));
    d1.prepare(
      "INSERT OR IGNORE INTO users (id,email,name,role,status) VALUES (?, 'u1@x.test', 'One', 'user', 'active')"
    ).run(USER);
    d1.prepare(
      "UPDATE projects SET user_id = ?, name = 'One', repository = 'o/one' WHERE id = ?"
    ).run(USER, PROJECT);
    d1.prepare(
      "INSERT OR REPLACE INTO project_members (project_id,user_id,role,status) VALUES (?, ?, 'owner', 'active')"
    ).run(PROJECT, USER);
    const notified = vi.fn().mockResolvedValue({ id: 'n-1' });
    Object.assign(env, {
      NOTIFICATION: {
        idFromName: (name: string) => name,
        get: () => ({
          createNotification: notified,
          claimNotificationDeduplication: vi.fn().mockResolvedValue(true),
        }),
      },
    });
    return notified;
  }

  async function sleepTheTask() {
    const sweep = await runSessionSleepSweep(env);
    expect(sweep.slept).toBe(1);
    assertSleeping();
  }

  async function runDeliveryAlarm() {
    processPromptDeliveryAlarm(sql, env as never, hooks);
    await Promise.all(deliveries.splice(0));
  }

  function inbox(sourceKind: string) {
    return doDb
      .prepare(
        `SELECT target_session_id AS target, source_task_id AS sourceTask, delivery_state AS state
           FROM session_inbox WHERE source_kind = ?`
      )
      .all(sourceKind);
  }

  it.each(producedCallbacks)(
    '$name callback parks, sleeps, schedules and resumes the retained task',
    async (provider) => {
      const response = await callback(provider.callback);
      expect(response.status).toBe(200);
      const task = await response.json();
      expect(task.status).toBe('in_progress');
      expect(task.admissionState).toBe('provider_limit_waiting');
      expect(task.admissionReason).toContain('UTC');
      expect(
        d1
          .prepare(
            "SELECT status FROM credential_limit_windows WHERE window_type='provider.prompt_rejection'"
          )
          .get()
      ).toEqual({ status: 'rejected' });
      expect(mocks.cleanupTaskRun).not.toHaveBeenCalled();
      expect(
        sql.exec('SELECT content FROM chat_messages WHERE role = ?', 'system').toArray()[0]
      ).toMatchObject({ content: task.admissionReason });
      expect(
        d1.prepare('SELECT sleep_status FROM session_snapshots WHERE chat_session_id = ?').get(CHAT)
      ).toEqual({ sleep_status: 'scheduled' });
      const persisted = d1
        .prepare('SELECT provider_limit_wait_json AS value FROM tasks WHERE id = ?')
        .get(TASK) as { value: string };
      const wait = JSON.parse(persisted.value);
      // Duplicate provider callbacks repair intent but never spend another attempt.
      expect((await callback(provider.callback)).status).toBe(200);
      expect(
        JSON.parse(
          (
            d1
              .prepare('SELECT provider_limit_wait_json AS value FROM tasks WHERE id = ?')
              .get(TASK) as { value: string }
          ).value
        ).attempts
      ).toBe(1);
      await sleepTheTask();
      vi.setSystemTime(wait.nextRetryAt);
      await runScheduleAlarm(sql, env as never, hooks);
      expect(inbox('scheduled_action')).toEqual([
        { target: CHAT, sourceTask: TASK, state: 'queued' },
      ]);
      await runDeliveryAlarm();
      expect(recovery.ensure).toHaveBeenCalledOnce();
      expect(recovery.ensure).toHaveBeenCalledWith(
        env,
        PROJECT,
        CHAT,
        expect.objectContaining({ taskId: TASK }),
        { isDeliveryStillAuthorized: expect.any(Function), requestedAt: expect.any(Number) }
      );
      const prompt = sql
        .exec('SELECT content FROM session_inbox WHERE source_kind = ?', 'scheduled_action')
        .toArray()[0];
      expect(prompt).toMatchObject({
        content: expect.stringContaining('Continue the assigned task'),
      });
      expect(prompt).toMatchObject({
        content: expect.stringContaining('Do not blindly replay'),
      });
      expect(provider).toBeTruthy();
    }
  );

  it('six distinct prompt rejections in one rounded reset window retain one automatic wake', async () => {
    const reset = Date.now() + 100 * MINUTE;
    let first: {
      attempts: number;
      nextRetryAt: number;
      scheduleKey: string;
      scheduleId: string;
    } | null = null;
    for (let prompt = 1; prompt <= 6; prompt++) {
      if (prompt > 1) vi.setSystemTime(Date.now() + 2 * MINUTE);
      expect(
        (
          await callback({
            ...producedCallbacks[0].callback,
            providerLimitPromptAttemptId: prompt,
            // Successive provider reports round the same reset up/down.
            providerLimitResetsAt: reset + (prompt % 2 ? 0 : 30_000),
          })
        ).status
      ).toBe(200);
      const row = d1
        .prepare('SELECT provider_limit_wait_json AS value,admission_state FROM tasks WHERE id=?')
        .get(TASK) as { value: string; admission_state: string };
      const wait = JSON.parse(row.value);
      if (!first) first = wait;
      expect(wait).toMatchObject({
        phase: 'waiting',
        attempts: 1,
        resetsAt: reset,
        scheduleKey: first!.scheduleKey,
        scheduleId: first!.scheduleId,
        nextRetryAt: first!.nextRetryAt,
      });
      expect(row.admission_state).toBe('provider_limit_waiting');
    }
    expect(sql.exec('SELECT count(*) AS count FROM project_schedules').toArray()[0]).toEqual({
      count: 1,
    });
    await sleepTheTask();
    vi.setSystemTime(first!.nextRetryAt);
    await runScheduleAlarm(sql, env as never, hooks);
    expect(inbox('scheduled_action')).toEqual([
      { target: CHAT, sourceTask: TASK, state: 'queued' },
    ]);
    await runDeliveryAlarm();
    expect(recovery.ensure).toHaveBeenCalledOnce();
    expect(recovery.ensure).toHaveBeenCalledWith(
      env,
      PROJECT,
      CHAT,
      expect.objectContaining({ taskId: TASK }),
      { isDeliveryStillAuthorized: expect.any(Function), requestedAt: expect.any(Number) }
    );
  });

  it('callback respects the configured reset-window tolerance instead of grouping a later window', async () => {
    await updateAdminSettings(env, {
      actorUserId: USER,
      changes: [{ name: 'operations.providerLimitResetWindowToleranceMs', value: 1000 }],
    });
    const reset = Date.now() + 100 * MINUTE;
    for (let prompt = 1; prompt <= 2; prompt++) {
      expect(
        (
          await callback({
            ...producedCallbacks[0].callback,
            providerLimitPromptAttemptId: prompt,
            providerLimitResetsAt: reset + (prompt - 1) * 30_000,
          })
        ).status
      ).toBe(200);
    }
    const row = d1
      .prepare('SELECT provider_limit_wait_json AS value FROM tasks WHERE id=?')
      .get(TASK) as { value: string };
    expect(JSON.parse(row.value)).toMatchObject({
      phase: 'waiting',
      attempts: 2,
      resetsAt: reset + 30_000,
    });
    expect(sql.exec('SELECT count(*) AS count FROM project_schedules').toArray()[0]).toEqual({
      count: 2,
    });
  });

  it('known reset windows keep an automatic wake after the unknown-reset wait budget', async () => {
    let nextRetryAt = Date.now();
    for (let window = 1; window <= 5; window++) {
      vi.setSystemTime(nextRetryAt + 1);
      expect(
        (
          await callback({
            ...producedCallbacks[0].callback,
            providerLimitPromptAttemptId: window,
            providerLimitResetsAt: Date.now() + 100 * MINUTE,
          })
        ).status
      ).toBe(200);
      const row = d1
        .prepare('SELECT provider_limit_wait_json AS value,admission_state FROM tasks WHERE id=?')
        .get(TASK) as { value: string; admission_state: string };
      const wait = JSON.parse(row.value);
      expect(wait.phase).toBe('waiting');
      expect(wait.scheduleId).toBeTruthy();
      expect(row.admission_state).toBe('provider_limit_waiting');
      nextRetryAt = wait.nextRetryAt;
    }
    await sleepTheTask();
    vi.setSystemTime(nextRetryAt);
    await runScheduleAlarm(sql, env as never, hooks);
    await runDeliveryAlarm();
    expect(recovery.ensure).toHaveBeenCalledOnce();
  });

  it('repeated unknown-reset rejections before the retry do not spend the wait budget', async () => {
    for (let prompt = 1; prompt <= 6; prompt++) {
      expect(
        (
          await callback({
            toStatus: 'failed',
            errorMessage: 'provider_limit_reached',
            providerLimitAgentSessionId: 'agent-1',
            providerLimitCredentialGeneration: 1,
            providerLimitPromptAttemptId: prompt,
          })
        ).status
      ).toBe(200);
    }
    const row = d1
      .prepare('SELECT provider_limit_wait_json AS value FROM tasks WHERE id=?')
      .get(TASK) as { value: string };
    expect(JSON.parse(row.value)).toMatchObject({ phase: 'waiting', attempts: 1, resetsAt: null });
    expect(sql.exec('SELECT count(*) AS count FROM project_schedules').toArray()[0]).toEqual({
      count: 1,
    });
  });

  it.each([
    { interval: 180_000, delay: 120_000, immediate: false },
    { interval: 60_000, delay: 120_000, immediate: true },
    { interval: 120_000, delay: 120_000, immediate: false },
    { interval: 180_000, delay: 120_000, immediate: false, checkpointFault: true },
    { interval: 180_000, delay: 120_000, immediate: false, ambiguousReceipt: true },
    { interval: 180_000, delay: 120_000, immediate: false, missingReceipt: true },
    { interval: 180_000, delay: 120_000, immediate: false, blockedAtCommit: true },
    { interval: 180_000, delay: 120_000, immediate: false, staleGeneration: true },
  ])(
    'provider reset $delay with configured idle interval $interval uses immediate=$immediate',
    async ({
      interval,
      delay,
      immediate,
      checkpointFault,
      ambiguousReceipt,
      missingReceipt,
      blockedAtCommit,
      staleGeneration,
    }) => {
      env.SESSION_SLEEP_AFTER_MS = String(interval);
      expect(
        (
          await callback({
            ...producedCallbacks[0].callback,
            providerLimitResetsAt: Date.now() + delay,
          })
        ).status
      ).toBe(200);
      const snapshot = d1
        .prepare('SELECT sleep_after AS due FROM session_snapshots WHERE chat_session_id=?')
        .get(CHAT) as { due: string };
      expect(Date.parse(snapshot.due) - Date.now()).toBe(immediate ? 0 : interval);
      // Force the scheduling receipt due; the authoritative policy must still retain a short wait.
      d1.prepare('UPDATE session_snapshots SET sleep_after=? WHERE chat_session_id=?').run(
        START.toISOString(),
        CHAT
      );
      const sweep = await runSessionSleepSweep(env);
      expect(sweep.slept).toBe(immediate ? 1 : 0);
      if (!immediate) {
        expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
        const stored = d1
          .prepare('SELECT provider_limit_wait_json AS value FROM tasks WHERE id=?')
          .get(TASK) as { value: string };
        const wait = JSON.parse(stored.value);
        const capabilities = {
          protocolVersion: 1,
          runtimeIdentity: 'fixture-runtime',
          promptReceipts: {
            supported: true,
            lookup: true,
            states: ['accepted', 'in_flight', 'completed', 'not_found', 'ambiguous'],
          },
          checkpointRollover: {
            supported: false,
            automatic: false,
            states: [],
            defaultGraceMs: 0,
            maxGraceMs: 0,
            operationTimeoutMs: 0,
          },
        };
        let acceptedReceipt: object | null = null;
        mocks.nodeAgentRequest.mockImplementation(async (_node, _env, path: string) =>
          path.includes('capabilities') ? capabilities : acceptedReceipt
        );
        mocks.sendPrompt.mockImplementation(async (...args: unknown[]) => {
          const opts = args[7] as {
            deliveryId: string;
            beforeExternalMutation?: () => Promise<void>;
          };
          await opts.beforeExternalMutation?.();
          if (missingReceipt) return { status: 'accepted', sessionId: 'agent-1' };
          if (staleGeneration)
            d1.prepare(
              "UPDATE agent_sessions SET agent_credential_generation=2 WHERE id='agent-1'"
            ).run();
          acceptedReceipt = {
            deliveryId: opts.deliveryId,
            state: ambiguousReceipt ? 'ambiguous' : 'in_flight',
            runtimeIdentity: 'fixture-runtime',
            acceptedAt: ambiguousReceipt ? null : Date.now() - 1_000,
            completedAt: null,
          };
          return { status: 'accepted', sessionId: 'agent-1', receipt: acceptedReceipt };
        });
        vi.setSystemTime(wait.nextRetryAt);
        await runScheduleAlarm(sql, env as never, hooks);
        const originalPrepare = env.DATABASE.prepare.bind(env.DATABASE);
        let failCheckpoint = !!checkpointFault;
        const prepareSpy = vi.spyOn(env.DATABASE, 'prepare').mockImplementation((query: string) => {
          const statement = originalPrepare(query);
          if (!query.includes("json_set(provider_limit_wait_json,'$.phase','released')"))
            return statement;
          const originalBind = statement.bind.bind(statement);
          statement.bind = (...values: unknown[]) => {
            const bound = originalBind(...values);
            const originalRun = bound.run.bind(bound);
            bound.run = async () => {
              const current = JSON.parse(
                (
                  d1
                    .prepare('SELECT provider_limit_wait_json AS value FROM tasks WHERE id=?')
                    .get(TASK) as { value: string }
                ).value
              );
              d1.prepare(
                "UPDATE tasks SET provider_limit_wait_json=?,admission_state=CASE WHEN ? THEN 'provider_limit_blocked' ELSE admission_state END WHERE id=?"
              ).run(
                JSON.stringify({
                  ...current,
                  scheduleId: current.scheduleId,
                  benignReceiptMetadata: 'retained',
                  ...(blockedAtCommit
                    ? { phase: 'blocked', reason: 'Blocked: synthetic test-only concurrent block' }
                    : {}),
                }),
                blockedAtCommit ? 1 : 0,
                TASK
              );
              if (failCheckpoint) {
                failCheckpoint = false;
                throw new Error('synthetic test-only checkpoint outage');
              }
              return originalRun();
            };
            return bound;
          };
          return statement;
        });
        await runDeliveryAlarm();
        if (checkpointFault) {
          expect(
            JSON.parse(
              (
                d1
                  .prepare('SELECT provider_limit_wait_json AS value FROM tasks WHERE id=?')
                  .get(TASK) as { value: string }
              ).value
            ).phase
          ).toBe('waiting');
          const retry = sql
            .exec(
              "SELECT delivery_state,next_attempt_at FROM session_inbox WHERE source_kind='scheduled_action'"
            )
            .toArray()[0];
          expect(retry?.delivery_state).not.toBe('delivered');
          expect(retry?.delivery_state).toBe('delivering');
          vi.setSystemTime(
            Date.now() + resolveDurableExecutionConfig(env as never).receiptTimeoutMs + 1
          );
          await runDeliveryAlarm();
        }
        prepareSpy.mockRestore();
        if (ambiguousReceipt || missingReceipt || blockedAtCommit || staleGeneration) {
          const unchanged = JSON.parse(
            (
              d1
                .prepare('SELECT provider_limit_wait_json AS value FROM tasks WHERE id=?')
                .get(TASK) as { value: string }
            ).value
          );
          expect(unchanged.phase).toBe(blockedAtCommit ? 'blocked' : 'waiting');
          expect(mocks.sendPrompt).toHaveBeenCalledOnce();
          expect(recovery.ensure).not.toHaveBeenCalled();
          return;
        }
        expect(recovery.ensure).not.toHaveBeenCalled();
        expect(mocks.sendPrompt).toHaveBeenCalledOnce();
        expect(
          JSON.parse(
            (
              d1
                .prepare('SELECT provider_limit_wait_json AS value FROM tasks WHERE id=?')
                .get(TASK) as { value: string }
            ).value
          ).phase
        ).toBe('released');
        const releasedWait = JSON.parse(
          (
            d1
              .prepare('SELECT provider_limit_wait_json AS value FROM tasks WHERE id=?')
              .get(TASK) as { value: string }
          ).value
        );
        expect(releasedWait).toMatchObject({
          benignReceiptMetadata: 'retained',
          attempts: wait.attempts,
          credentialKey: wait.credentialKey,
        });
        vi.setSystemTime(wait.deadlineAt + 1);
        expect(await preserveProviderLimitWait(env, TASK, Date.now())).toBe(false);
        expect(
          d1.prepare('SELECT admission_state AS state FROM tasks WHERE id=?').get(TASK)
        ).toEqual({ state: null });
        expect(
          sql
            .exec("SELECT content FROM session_inbox WHERE source_kind='scheduled_action'")
            .toArray()[0]
        ).toMatchObject({ content: expect.stringContaining('Do not blindly replay') });
        expect(
          (
            await callback({
              executionStep: 'awaiting_followup',
              promptSucceeded: true,
              providerLimitAgentSessionId: 'agent-1',
              providerLimitCredentialGeneration: 1,
              providerLimitPromptAttemptId: 2,
              promptStartedAt: wait.nextRetryAt,
            })
          ).status
        ).toBe(200);
        expect(
          d1.prepare('SELECT provider_limit_wait_json AS value FROM tasks WHERE id=?').get(TASK)
        ).toEqual({ value: null });
      }
    }
  );

  it('a parked task with a tool in flight cannot sleep, then sleeps when canonical activity clears', async () => {
    await callback(producedCallbacks[0].callback);
    const idle = mocks.getSessionState.getMockImplementation();
    mocks.getSessionState.mockResolvedValue({
      activity: 'idle',
      activityAt: START.getTime(),
      runtimeWorkState: 'active',
      runtimeWorkCount: 1,
      runtimeWorkSource: 'claude_background_tasks',
      runtimeWorkUpdatedAt: START.getTime(),
      runtimeWorkProgressAt: START.getTime(),
    });
    const blocked = await runSessionSleepSweep(env);
    expect(blocked.slept).toBe(0);
    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
    expect(d1.prepare('SELECT status FROM tasks WHERE id = ?').get(TASK)).toEqual({
      status: 'in_progress',
    });
    if (!idle) throw new Error('Missing activity fixture');
    mocks.getSessionState.mockImplementation(idle);
    // The earlier deferral is a scheduling receipt; allow its bounded retry due.
    const due = d1
      .prepare('SELECT sleep_after AS due FROM session_snapshots WHERE chat_session_id = ?')
      .get(CHAT) as { due: string };
    vi.setSystemTime(new Date(Date.parse(due.due) + 1));
    await sleepTheTask();
  });

  it('ordinary idle still waits the full interval, while explicit Sleep remains immediate', async () => {
    await queueWorkspaceSessionSleep(env, {
      workspaceId: 'workspace-1',
      userId: USER,
      reason: 'ordinary idle scheduling',
      sleepAfterMs: 0,
    });
    const before = await runSessionSleepSweep(env);
    expect(before.slept).toBe(0);
    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
    await sleepWorkspaceSession(env, {
      workspaceId: 'workspace-1',
      userId: USER,
      reason: 'explicit sleep',
    });
    expect(d1.prepare('SELECT status FROM tasks WHERE id = ?').get(TASK)).toEqual({
      status: 'sleeping',
    });
  });

  it('a successful early turn clears the wait and cancels its future continuation, while cancellation does not', async () => {
    expect((await callback(producedCallbacks[0].callback)).status).toBe(200);
    const wait = JSON.parse(
      (
        d1
          .prepare('SELECT provider_limit_wait_json AS value FROM tasks WHERE id = ?')
          .get(TASK) as { value: string }
      ).value
    );
    expect(wait.scheduleId).toBeTruthy();
    // Cancellation/checkpoint callbacks have this step too, but no success signal.
    await callback({ executionStep: 'awaiting_followup' });
    expect(
      d1.prepare('SELECT provider_limit_wait_json AS value FROM tasks WHERE id = ?').get(TASK)
    ).toMatchObject({ value: expect.any(String) });
    await callback({ executionStep: 'awaiting_followup', promptSucceeded: true });
    expect(
      d1.prepare('SELECT provider_limit_wait_json AS value FROM tasks WHERE id = ?').get(TASK)
    ).toMatchObject({ value: expect.any(String) });
    const successful = await callback({
      executionStep: 'awaiting_followup',
      promptSucceeded: true,
      providerLimitAgentSessionId: 'agent-1',
      providerLimitCredentialGeneration: 1,
      providerLimitPromptAttemptId: 2,
      promptStartedAt: wait.observedAt + 1,
    });
    expect(await successful.json()).toMatchObject({ status: 'in_progress' });
    expect(successful.status).toBe(200);
    expect(
      d1.prepare('SELECT provider_limit_wait_json AS value FROM tasks WHERE id = ?').get(TASK)
    ).toEqual({ value: null });
    expect(getSchedule(sql, PROJECT, wait.scheduleId)?.state).toBe('cancelled');
    vi.setSystemTime(wait.nextRetryAt);
    await runScheduleAlarm(sql, env as never, hooks);
    expect(inbox('scheduled_action')).toEqual([]);
  });

  it('a success from before the wait or after pin blocking cannot clear it', async () => {
    await callback(producedCallbacks[0].callback);
    const wait = JSON.parse(
      (
        d1
          .prepare('SELECT provider_limit_wait_json AS value FROM tasks WHERE id = ?')
          .get(TASK) as { value: string }
      ).value
    );
    const success = {
      executionStep: 'awaiting_followup',
      promptSucceeded: true,
      providerLimitAgentSessionId: 'agent-1',
      providerLimitCredentialGeneration: 1,
      providerLimitPromptAttemptId: 2,
      promptStartedAt: wait.observedAt - 1,
    };
    await callback(success);
    expect(
      d1.prepare('SELECT provider_limit_wait_json AS value FROM tasks WHERE id = ?').get(TASK)
    ).toMatchObject({ value: expect.any(String) });
    d1.prepare(
      "UPDATE tasks SET provider_limit_wait_json = ?,admission_state='provider_limit_blocked' WHERE id = ?"
    ).run(JSON.stringify({ ...wait, phase: 'blocked' }), TASK);
    await callback({ ...success, promptStartedAt: wait.observedAt + 1 });
    expect(d1.prepare('SELECT admission_state FROM tasks WHERE id = ?').get(TASK)).toEqual({
      admission_state: 'provider_limit_blocked',
    });
  });

  it('a rejection from a superseded stopped session cannot park current work', async () => {
    d1.prepare("UPDATE agent_sessions SET status='stopped'").run();
    d1.prepare(
      "INSERT INTO agent_sessions(id,user_id,workspace_id,status,agent_credential_generation) SELECT 'new-agent',user_id,workspace_id,'running',1 FROM agent_sessions LIMIT 1"
    ).run();
    await callback({
      ...producedCallbacks[0].callback,
      providerLimitAgentSessionId: 'agent-1',
      providerLimitCredentialGeneration: 1,
    });
    expect(
      d1.prepare('SELECT status,provider_limit_wait_json FROM tasks WHERE id = ?').get(TASK)
    ).toEqual({ status: 'in_progress', provider_limit_wait_json: null });
  });

  it('an obsolete admitted continuation is rejected by the real delivery guard after success', async () => {
    await callback(producedCallbacks[0].callback);
    await sleepTheTask();
    const wait = JSON.parse(
      (
        d1
          .prepare('SELECT provider_limit_wait_json AS value FROM tasks WHERE id = ?')
          .get(TASK) as { value: string }
      ).value
    );
    vi.setSystemTime(wait.nextRetryAt);
    await runScheduleAlarm(sql, env as never, hooks);
    expect(inbox('scheduled_action')).toHaveLength(1);
    d1.prepare('UPDATE tasks SET provider_limit_wait_json = NULL WHERE id = ?').run(TASK);
    await runDeliveryAlarm();
    expect(recovery.ensure).not.toHaveBeenCalled();
    expect(inbox('scheduled_action')[0]).toMatchObject({ state: 'failed' });
  });

  it.each(['agent_prompt_failed', 'model_provider_credential_rejected', 'provider_overloaded'])(
    'an ordinary %s callback still fails the task',
    async (errorMessage) => {
      const response = await callback({ toStatus: 'failed', errorMessage });
      expect(response.status).toBe(200);
      expect(d1.prepare('SELECT status FROM tasks WHERE id = ?').get(TASK)).toEqual({
        status: 'failed',
      });
      expect(
        d1.prepare('SELECT provider_limit_wait_json AS value FROM tasks WHERE id = ?').get(TASK)
      ).toEqual({ value: null });
    }
  );

  it('a stale explicit limit callback cannot fail or rebind a newer credential generation', async () => {
    const response = await callback({
      ...producedCallbacks[0].callback,
      providerLimitAgentSessionId: 'agent-1',
      providerLimitCredentialGeneration: 0,
      providerLimitPromptAttemptId: 1,
    });
    expect(response.status).toBe(200);
    expect(
      d1
        .prepare('SELECT status,provider_limit_wait_json AS value FROM tasks WHERE id = ?')
        .get(TASK)
    ).toEqual({ status: 'in_progress', value: null });
  });

  it('unknown reset retries are bounded across restored runtime generations', async () => {
    for (let i = 0; i < 4; i++) {
      if (i) {
        const row = d1
          .prepare('SELECT provider_limit_wait_json AS value FROM tasks WHERE id=?')
          .get(TASK) as { value: string };
        vi.setSystemTime(JSON.parse(row.value).nextRetryAt + 1);
        d1.prepare('UPDATE agent_sessions SET id = ?').run(`agent-${i + 1}`);
      }
      const response = await callback({
        toStatus: 'failed',
        errorMessage: 'provider_limit_reached',
      });
      expect(response.status).toBe(200);
    }
    const task = d1
      .prepare('SELECT status,admission_state,admission_reason FROM tasks WHERE id = ?')
      .get(TASK);
    expect(task).toMatchObject({
      status: 'in_progress',
      admission_state: 'provider_limit_blocked',
      admission_reason: expect.stringContaining('budget exhausted'),
    });
    expect(sql.exec('SELECT count(*) AS count FROM project_schedules').toArray()[0]).toEqual({
      count: 3,
    });
  });

  it('real rejected callbacks block, sleep and resume through the owner HTTP action into snapshot recovery', async () => {
    // The real wake reads placement/profile settings beyond the sleep boundary.
    const absentTables = Object.values(schema).filter(
      (value): value is SQLiteTable =>
        is(value, SQLiteTable) &&
        !d1
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
          .get(getTableName(value))
    );
    createSchemaTables(d1, absentTables);
    d1.exec(`INSERT INTO credentials(id,user_id,provider,credential_type,credential_kind,is_active,encrypted_token,iv)
      VALUES ('cloud-credential','user-1','hetzner','cloud-provider','api-key',1,'encrypted','iv');
      UPDATE projects SET default_location='nbg1',default_branch='main',repository='owner/repo',installation_id='install-1' WHERE id='project-1';
      UPDATE nodes SET cloud_provider='hetzner',vm_size='small',vm_location='nbg1' WHERE id='node-1'`);
    // The user picked machines: the wake places on the pool, and nothing joins it on its own.
    // Prepare the validated bundled catalog; this callback/wake fixture's synthetic
    // credential is not encrypted for a live cloud-provider lookup.
    await ensurePoolsWithStarterMachines(drizzle(env.DATABASE, { schema }) as never, {
      userId: 'user-1',
      projectId: 'project-1',
      includeInstallation: true,
    });
    for (let prompt = 1; prompt <= 4; prompt++) {
      if (prompt > 1) {
        const row = d1
          .prepare('SELECT provider_limit_wait_json AS value FROM tasks WHERE id=?')
          .get(TASK) as { value: string };
        vi.setSystemTime(JSON.parse(row.value).nextRetryAt + 1);
      }
      expect(
        (
          await callback({
            toStatus: 'failed',
            errorMessage: 'provider_limit_reached',
            providerLimitAgentSessionId: 'agent-1',
            providerLimitCredentialGeneration: 1,
            providerLimitPromptAttemptId: prompt,
          })
        ).status
      ).toBe(200);
    }
    await sleepTheTask();
    expect(await preserveProviderLimitWait(env, TASK, Date.now())).toBe(true);
    expect(listActiveAttentionMarkers(sql, CHAT)).toEqual([
      expect.objectContaining({ kind: 'provider_limit_blocked' }),
    ]);
    const actual = await vi.importActual<typeof import('../../src/services/session-recovery')>(
      '../../src/services/session-recovery'
    );
    recovery.ensure.mockImplementation(actual.ensureSessionRecovery);
    recovery.start.mockResolvedValue(undefined);
    const app = new Hono<{ Bindings: Env }>();
    app.onError((error, c) =>
      error instanceof AppError
        ? c.json(error.toJSON(), error.statusCode)
        : c.json({ error: String(error) }, 500)
    );
    app.route('/projects/:projectId/tasks', providerLimitResumeRoutes);
    const response = await app.request(
      `/projects/${PROJECT}/tasks/${TASK}/provider-limit/resume`,
      { method: 'POST' },
      env
    );
    expect(response.status, await response.clone().text()).toBe(202);
    expect(await response.json()).toEqual({ status: 'waking', taskId: TASK });
    expect(recovery.start).toHaveBeenCalledOnce();
    expect(recovery.start.mock.calls[0]?.[1]).toMatchObject({
      taskId: TASK,
      resumeSnapshotChatSessionId: CHAT,
    });
    expect(d1.prepare('SELECT status,admission_state FROM tasks WHERE id=?').get(TASK)).toEqual({
      status: 'queued',
      admission_state: null,
    });
    expect(
      d1.prepare('SELECT recovery_status FROM session_snapshots WHERE chat_session_id=?').get(CHAT)
    ).toEqual({ recovery_status: 'waking' });
    expect(listActiveAttentionMarkers(sql, CHAT)).toHaveLength(0);
  });

  it('preserves an exhausted unknown-reset block after its runtime was deleted', async () => {
    // Distinct real callback incidents exhaust the existing consecutive budget.
    await rejectDistinctIncidents('blocked-agent');
    const before = d1
      .prepare(
        'SELECT admission_state,admission_reason,provider_limit_wait_json FROM tasks WHERE id=?'
      )
      .get(TASK) as {
      admission_state: string;
      admission_reason: string;
      provider_limit_wait_json: string;
    };
    const wait = JSON.parse(before.provider_limit_wait_json);
    expect(wait).toMatchObject({ phase: 'blocked', resetsAt: null, attempts: 4 });
    expect(before.admission_state).toBe('provider_limit_blocked');
    expect(before.admission_reason).toContain('budget exhausted');

    // Boundary state left by a completed runtime deletion. Retain workspaceId
    // on the task so preservation reaches the real no-live-generation verdict.
    d1.prepare("UPDATE workspaces SET status='deleted' WHERE id='workspace-1'").run();
    d1.prepare("UPDATE nodes SET status='deleted' WHERE id='node-1'").run();
    d1.prepare("UPDATE agent_sessions SET status='stopped'").run();
    d1.prepare(
      "UPDATE session_snapshots SET sleeping_at=?,sleep_status='sleeping' WHERE chat_session_id=?"
    ).run(new Date().toISOString(), CHAT);
    const schedulesBefore = sql
      .exec('SELECT count(*) AS count FROM project_schedules')
      .toArray()[0];
    mocks.createProjectSchedule.mockClear();
    mocks.sendPrompt.mockClear();
    recovery.ensure.mockClear();
    vi.setSystemTime(wait.nextRetryAt + 1);

    expect(await preserveProviderLimitWait(env, TASK, Date.now())).toBe(true);
    expect(await preserveProviderLimitWait(env, TASK, Date.now())).toBe(true);
    expect(
      d1
        .prepare(
          'SELECT admission_state,admission_reason,provider_limit_wait_json FROM tasks WHERE id=?'
        )
        .get(TASK)
    ).toEqual(before);
    expect(mocks.createProjectSchedule).not.toHaveBeenCalled();
    expect(sql.exec('SELECT count(*) AS count FROM project_schedules').toArray()[0]).toEqual(
      schedulesBefore
    );
    // Existing schedules may be due, but a blocked wait must not deliver work.
    await runScheduleAlarm(sql, env as never, hooks);
    await runDeliveryAlarm();
    expect(mocks.sendPrompt).not.toHaveBeenCalled();
    expect(recovery.ensure).not.toHaveBeenCalled();
    expect(d1.prepare('SELECT status FROM tasks WHERE id=?').get(TASK)).toEqual({
      status: 'in_progress',
    });
  });

  it('a usage-limit wait files no inbox error item, and its block supersedes an open failed-wake item', async () => {
    // Inbox slice E on the real callback route: waiting for a provider usage limit is not a
    // failed start. The shipped asks migrations, not the drizzle mirror.
    const notified = seedInboxOwner();
    const errorAsk = (key: string) =>
      d1.prepare("SELECT status FROM asks WHERE kind = 'error' AND dedupe_key = ?").get(key) as
        { status: string } | undefined;

    // A failed wake earlier in this chat, filed by the real ProjectData port.
    const wakeItem = await inboxErrorsPort.fileWakeFailure(env as never, {
      projectId: PROJECT,
      sessionId: CHAT,
      createdByUserId: USER,
      topic: 'Ship it',
    });
    expect(wakeItem?.created).toBe(true);

    // Distinct rejected prompts: the first waits, the budget then exhausts into a block.
    // While it only waits, nothing is filed for the task, inline or by the sweep.
    await rejectDistinctIncidents('limit-agent', () =>
      expect(d1.prepare('SELECT status FROM tasks WHERE id=?').get(TASK)).toEqual({
        status: 'in_progress',
      })
    );
    expect(
      JSON.parse(
        (
          d1
            .prepare('SELECT provider_limit_wait_json AS value FROM tasks WHERE id=?')
            .get(TASK) as {
            value: string;
          }
        ).value
      )
    ).toMatchObject({ phase: 'blocked' });

    // Liveness: a genuine failure of another task in the same sweep tick is filed.
    d1.prepare(
      "INSERT INTO tasks (id, project_id, user_id, title, status, chat_session_id, updated_at) VALUES ('task-genuine', ?, ?, 'Genuine', 'in_progress', 'chat-genuine', ?)"
    ).run(PROJECT, USER, new Date().toISOString());
    await markTaskFailedIfNonTerminal(env.DATABASE, 'task-genuine', 'Task runner startup failed');
    const stats = await runInboxSystemErrorSweep(env);
    expect(stats.filed).toBe(1);
    expect(errorAsk('error:task:task-genuine')).toMatchObject({ status: 'open' });
    expect(errorAsk(`error:task:${TASK}`)).toBeUndefined();
    expect(await fileTaskFailure(env, PROJECT, TASK)).toBeNull();
    // Nor did the person get an error notification for the waiting task; the genuine one did.
    const errorNoticeTasks = notified.mock.calls
      .map(([, n]) => n as { type?: string; title?: string; taskId?: string | null })
      // Task-failure notices only: the failed-wake item filed above also names this task.
      .filter((n) => n.type === 'error' && !n.title?.startsWith("Couldn't wake"))
      .map((n) => n.taskId);
    expect(errorNoticeTasks).toEqual(['task-genuine']);

    // The blocked task sleeps and the block is presented to the chat (the real path that
    // resolves the wake_failed marker): it supersedes the failed-wake item too.
    expect(d1.prepare('SELECT status FROM asks WHERE id = ?').get(wakeItem?.id)).toEqual({
      status: 'open',
    });
    await sleepTheTask();
    expect(await preserveProviderLimitWait(env, TASK, Date.now())).toBe(true);
    expect(
      d1
        .prepare('SELECT status, dedupe_key AS key, answer_json AS answer FROM asks WHERE id = ?')
        .get(wakeItem?.id)
    ).toEqual({ status: 'done', key: null, answer: '{"resolution":"superseded"}' });
    expect(listActiveAttentionMarkers(sql, CHAT)).toEqual([
      expect.objectContaining({ kind: 'provider_limit_blocked' }),
    ]);
  });

  it('a genuine agent_prompt_failed callback files one task error item inline, linked from its notification', async () => {
    const notified = seedInboxOwner();

    d1.prepare("UPDATE tasks SET title = 'Ship it' WHERE id = ?").run(TASK);
    // The exact report a staging VM agent sent when its agent could not start.
    const response = await callback({ toStatus: 'failed', errorMessage: 'agent_prompt_failed' });
    expect(response.status).toBe(200);
    await Promise.all(deliveries.splice(0));
    expect(d1.prepare('SELECT status FROM tasks WHERE id=?').get(TASK)).toEqual({
      status: 'failed',
    });
    const items = d1
      .prepare(
        "SELECT id, assignee_user_id AS assignee, title, status FROM asks WHERE kind = 'error'"
      )
      .all() as Array<{ id: string; assignee: string; title: string; status: string }>;
    expect(items).toEqual([
      expect.objectContaining({
        assignee: USER,
        status: 'open',
        title: "“Ship it” couldn't start",
      }),
    ]);
    const errorNotices = notified.mock.calls.filter(
      ([, n]) => (n as { type?: string }).type === 'error'
    );
    expect(errorNotices).toHaveLength(1);
    expect(errorNotices[0]?.[1]).toMatchObject({
      actionUrl: `/projects/${PROJECT}/inbox?item=${encodeURIComponent(`ask:${items[0]?.id}`)}`,
    });
    // The sweep after it files nothing more.
    expect((await runInboxSystemErrorSweep(env)).filed).toBe(0);
  });

  it.each(['stale', 'expired', 'unrelated', 'future', 'ambiguous', 'auth'] as const)(
    'legacy fallback ignores %s rejection evidence',
    async (shape) => {
      const observed =
        Date.now() + (shape === 'future' ? 1 : shape === 'stale' ? -2 * MINUTE - 1 : 0);
      d1.prepare(
        "INSERT INTO credential_limit_windows(project_id,credential_reference,status,resets_at,observed_at,window_type,updated_at) VALUES ('project-1',?,'rejected',?,?,'claude.five_hour',?)"
      ).run(
        shape === 'unrelated' ? 'cc_credentials:other' : 'cc_credentials:provider-1',
        shape === 'expired' ? Date.now() : Date.now() + MINUTE,
        observed,
        observed
      );
      if (shape === 'ambiguous')
        d1.prepare(
          "INSERT INTO agent_sessions(id,user_id,workspace_id,status,agent_credential_generation) SELECT 'new-agent',user_id,workspace_id,'running',1 FROM agent_sessions LIMIT 1"
        ).run();
      await callback({
        toStatus: 'failed',
        errorMessage:
          shape === 'auth' ? 'model_provider_credential_rejected' : 'agent_prompt_failed',
      });
      expect(
        d1.prepare('SELECT status,provider_limit_wait_json FROM tasks WHERE id=?').get(TASK)
      ).toEqual({ status: 'failed', provider_limit_wait_json: null });
    }
  );

  it('a provider wait cannot refresh or bypass an already overrun live runtime ceiling', async () => {
    await callback(producedCallbacks[0].callback);
    d1.prepare('UPDATE workspaces SET created_at=? WHERE id=?').run(
      new Date(Date.now() - 26 * 60 * MINUTE).toISOString(),
      'workspace-1'
    );
    expect(await preserveProviderLimitWait(env, TASK, Date.now())).toBe(false);
    expect(d1.prepare('SELECT status FROM workspaces WHERE id=?').get('workspace-1')).toEqual({
      status: 'running',
    });
  });

  it.each(['agent_prompt_failed', 'model_provider_credential_rejected', 'provider_overloaded'])(
    'current-source %s remains a failure even with a fresh rejected window',
    async (errorMessage) => {
      d1.prepare(
        "INSERT INTO credential_limit_windows(project_id,credential_reference,status,resets_at,observed_at,window_type,updated_at)VALUES('project-1','cc_credentials:provider-1','rejected',?,?,'claude.five_hour',?)"
      ).run(Date.now() + MINUTE, Date.now(), Date.now());
      await callback({
        toStatus: 'failed',
        errorMessage,
        providerLimitAgentSessionId: 'agent-1',
        providerLimitCredentialGeneration: 1,
        providerLimitPromptAttemptId: 1,
      });
      expect(
        d1.prepare('SELECT status,provider_limit_wait_json FROM tasks WHERE id=?').get(TASK)
      ).toEqual({ status: 'failed', provider_limit_wait_json: null });
    }
  );
  it('old agent generic failure parks only for just-observed rejection of the exact credential', async () => {
    d1.prepare(
      "INSERT INTO credential_limit_windows (project_id,credential_reference,status,resets_at,observed_at,window_type,updated_at) VALUES ('project-1','cc_credentials:provider-1','rejected',?,?,'claude.five_hour',?)"
    ).run(Date.now() + 60 * MINUTE, Date.now(), Date.now());
    expect(
      (await callback({ toStatus: 'failed', errorMessage: 'agent_prompt_failed' })).status
    ).toBe(200);
    expect(d1.prepare('SELECT status,admission_state FROM tasks WHERE id = ?').get(TASK)).toEqual({
      status: 'in_progress',
      admission_state: 'provider_limit_waiting',
    });
  });
  it('repairs a reordered persisted wait after an uncertain schedule response', async () => {
    expect((await callback(producedCallbacks[0].callback)).status).toBe(200);
    const row = d1.prepare('SELECT provider_limit_wait_json FROM tasks WHERE id=?').get(TASK) as {
      provider_limit_wait_json: string;
    };
    const saved = JSON.parse(row.provider_limit_wait_json);
    const scheduleId = saved.scheduleId;
    delete saved.scheduleId;
    const reordered = Object.fromEntries(Object.entries(saved).reverse());
    d1.prepare('UPDATE tasks SET provider_limit_wait_json=? WHERE id=?').run(
      JSON.stringify(reordered),
      TASK
    );
    mocks.createProjectSchedule.mockClear();
    expect((await callback(producedCallbacks[0].callback)).status).toBe(200);
    expect(mocks.createProjectSchedule).toHaveBeenCalledOnce();
    const repaired = d1
      .prepare('SELECT provider_limit_wait_json FROM tasks WHERE id=?')
      .get(TASK) as { provider_limit_wait_json: string };
    expect(JSON.parse(repaired.provider_limit_wait_json)).toMatchObject({
      attempts: 1,
      scheduleId,
    });
    expect(sql.exec('SELECT id FROM project_schedules').toArray()).toHaveLength(1);
  });

  it.each(['phase', 'deadlineAt'] as const)(
    'does not attach a stale schedule after concurrent %s change',
    async (field) => {
      const create = mocks.createProjectSchedule.getMockImplementation();
      if (!create) throw new Error('real schedule adapter missing');
      let scheduleId = '';
      mocks.createProjectSchedule.mockImplementation(async (...args) => {
        const result = await create(...args);
        scheduleId = result.schedule.id;
        d1.prepare(
          'UPDATE tasks SET provider_limit_wait_json=json_set(provider_limit_wait_json,?,?) WHERE id=?'
        ).run(`$.${field}`, field === 'phase' ? 'blocked' : Date.now() + 2 * MINUTE, TASK);
        return result;
      });
      expect((await callback(producedCallbacks[0].callback)).status).toBe(200);
      const row = d1.prepare('SELECT provider_limit_wait_json FROM tasks WHERE id=?').get(TASK) as {
        provider_limit_wait_json: string;
      };
      const current = JSON.parse(row.provider_limit_wait_json);
      expect(current.scheduleId).toBeUndefined();
      expect(current[field]).toBe(field === 'phase' ? 'blocked' : Date.now() + 2 * MINUTE);
      expect(getSchedule(sql, PROJECT, scheduleId)?.state).toBe('cancelled');
    }
  );
  describe('a person writes to a chat held by a provider limit (idea 01M7MMRHF3VZRKREC2XBMSC7HF)', () => {
    const HOUR = 60 * MINUTE;
    const DAY = 24 * HOUR;

    function accept(text: string, extra: Partial<Parameters<typeof acceptPromptDelivery>[3]> = {}) {
      // The person owns the chat: delivery re-checks the sender at submit time.
      sql.exec('UPDATE chat_sessions SET created_by_user_id = ? WHERE id = ?', USER, CHAT);
      return acceptPromptDelivery(sql, env as never, hooks, {
        targetSessionId: CHAT,
        displayContent: text,
        senderType: 'human',
        senderId: USER,
        sourceKind: 'user_followup',
        ...extra,
      });
    }

    /** Accept, then let the accept-time hold (a background step) finish. */
    async function followUp(text: string) {
      const accepted = await accept(text);
      await Promise.all(deliveries.splice(0));
      return accepted;
    }

    function delivery(id: string) {
      return doDb
        .prepare(
          `SELECT delivery_state AS state, terminal_reason AS terminal, expires_at AS expiresAt,
                  next_attempt_at AS nextAttemptAt
             FROM session_inbox WHERE id = ?`
        )
        .get(id) as {
        state: string;
        terminal: string | null;
        expiresAt: number;
        nextAttemptAt: number | null;
      };
    }

    const ttl = () => resolveDurableExecutionConfig(env as never).ttlMs;
    const wakeAsks = () =>
      d1
        .prepare("SELECT status FROM asks WHERE kind = 'error' AND dedupe_key = ?")
        .all(`error:wake:${CHAT}`);
    const wakeMessages = () =>
      sql
        .exec(
          "SELECT content FROM chat_messages WHERE role = 'system' AND content LIKE 'Wake failed:%'"
        )
        .toArray();
    const waitRow = () =>
      JSON.parse(
        (
          d1
            .prepare('SELECT provider_limit_wait_json AS value FROM tasks WHERE id=?')
            .get(TASK) as {
            value: string;
          }
        ).value
      ) as { phase: string; nextRetryAt: number; deadlineAt: number };

    /** The real callback parks the task for a weekly-style window, then the real sweep sleeps it. */
    async function parkAndSleep() {
      const response = await callback({
        ...producedCallbacks[0].callback,
        providerLimitResetsAt: Date.now() + 3 * DAY,
      });
      expect(response.status).toBe(200);
      const wait = waitRow();
      expect(wait.phase).toBe('waiting');
      await sleepTheTask();
      return wait;
    }

    /** What a committed wake does in ProjectData: the chat is active, readiness nudges it. */
    function commitWake() {
      sql.exec("UPDATE chat_sessions SET status = 'active' WHERE id = ?", CHAT);
      return applySessionWakeReady(
        sql,
        {
          projectId: PROJECT,
          chatSessionId: CHAT,
          workspaceId: 'workspace-1',
          agentSessionId: 'agent-1',
          fence: { runtime: 'vm', taskId: TASK, recoveryAttemptId: 'attempt-1' },
        },
        Date.now()
      );
    }

    /** The real wake, with what it needs to reach its claim (as in the owner-resume test above). */
    async function useRealWake() {
      const absentTables = Object.values(schema).filter(
        (value): value is SQLiteTable =>
          is(value, SQLiteTable) &&
          !d1
            .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
            .get(getTableName(value))
      );
      createSchemaTables(d1, absentTables);
      d1.exec(`INSERT INTO credentials(id,user_id,provider,credential_type,credential_kind,is_active,encrypted_token,iv)
        VALUES ('cloud-credential','user-1','hetzner','cloud-provider','api-key',1,'encrypted','iv');
        UPDATE projects SET default_location='nbg1',default_branch='main',repository='owner/repo',installation_id='install-1' WHERE id='project-1';
        UPDATE nodes SET cloud_provider='hetzner',vm_size='small',vm_location='nbg1' WHERE id='node-1'`);
      await ensurePoolsWithStarterMachines(drizzle(env.DATABASE, { schema }) as never, {
        userId: 'user-1',
        projectId: 'project-1',
        includeInstallation: true,
      });
      recovery.start.mockResolvedValue(undefined);
      const actual = await vi.importActual<typeof import('../../src/services/session-recovery')>(
        '../../src/services/session-recovery'
      );
      recovery.ensure.mockImplementation(actual.ensureSessionRecovery);
    }

    it('keeps the message past its TTL, parks it until the reset and files no wake error', async () => {
      const notified = seedInboxOwner();
      const wait = await parkAndSleep();

      const first = await followUp('Also update the changelog, please');
      // Accepted into a held chat: kept for the hold from the start.
      expect(delivery(first.message.id)).toMatchObject({
        expiresAt: wait.nextRetryAt + ttl(),
        nextAttemptAt: wait.nextRetryAt,
      });

      // The real delivery alarm does not even try the wake before the reset.
      await runDeliveryAlarm();
      expect(recovery.ensure).not.toHaveBeenCalled();

      // Well past the original TTL, through the real alarm: nothing expires, nothing is filed.
      vi.setSystemTime(Date.now() + 2 * HOUR);
      await runDeliveryAlarm();
      vi.setSystemTime(Date.now() + DAY);
      await runDeliveryAlarm();
      expect(delivery(first.message.id)).toEqual({
        state: 'queued',
        terminal: null,
        expiresAt: wait.nextRetryAt + ttl(),
        nextAttemptAt: wait.nextRetryAt,
      });
      expect(recovery.ensure).not.toHaveBeenCalled();
      expect(wakeAsks()).toEqual([]);
      expect(wakeMessages()).toEqual([]);
      expect(
        notified.mock.calls.filter(([, n]) => (n as { type?: string }).type === 'error')
      ).toEqual([]);

      // At the reset the message tries the wake the hold released, still alive.
      vi.setSystemTime(wait.nextRetryAt);
      await runDeliveryAlarm();
      expect(recovery.ensure).toHaveBeenCalledOnce();
      expect(delivery(first.message.id).state).toBe('retry_wait');

      // The committed wake releases it at once (no backoff wait), and the alarm submits it again.
      expect(commitWake()).toBeGreaterThan(0);
      expect(delivery(first.message.id).nextAttemptAt).toBe(Date.now());
      sql.exec("UPDATE chat_sessions SET status = 'sleeping' WHERE id = ?", CHAT);
      await runDeliveryAlarm();
      expect(recovery.ensure).toHaveBeenCalledTimes(2);
      expect(wakeAsks()).toEqual([]);
    });

    it('keeps a later message queued behind a parked one (only the lane head is ever claimed)', async () => {
      seedInboxOwner();
      const wait = await parkAndSleep();
      // The first message is claimed, learns of the hold from its not_ready result and parks.
      d1.prepare('UPDATE tasks SET provider_limit_wait_json = NULL WHERE id=?').run(TASK);
      const first = await followUp('First note');
      d1.prepare('UPDATE tasks SET provider_limit_wait_json = ? WHERE id=?').run(
        JSON.stringify(wait),
        TASK
      );
      await runDeliveryAlarm();
      expect(recovery.ensure).toHaveBeenCalledOnce();
      expect(delivery(first.message.id).nextAttemptAt).toBe(wait.nextRetryAt);

      // An hour later the person writes again: that message is never the head, so it is only
      // ever kept by the accept-time hold.
      vi.setSystemTime(Date.now() + HOUR);
      const second = await followUp('Second note');
      vi.setSystemTime(Date.now() + 2 * HOUR);
      await runDeliveryAlarm();
      expect(delivery(second.message.id)).toMatchObject({
        state: 'queued',
        expiresAt: wait.nextRetryAt + ttl(),
      });
      expect(delivery(first.message.id).state).toBe('retry_wait');
      expect(wakeAsks()).toEqual([]);
    });

    it('keeps a message whose accept finalizer failed after it was committed', async () => {
      seedInboxOwner();
      const wait = await parkAndSleep();
      vi.mocked(hooks.recalculateAlarm).mockRejectedValueOnce(new Error('alarm unavailable'));
      await expect(accept('Sent while the alarm write failed')).rejects.toThrow(
        'alarm unavailable'
      );
      await Promise.all(deliveries.splice(0));
      // The delivery was committed before the finalizer failed; the hold still reached it.
      expect(
        doDb
          .prepare(
            "SELECT expires_at AS expiresAt, next_attempt_at AS nextAttemptAt FROM session_inbox WHERE sender_type = 'human'"
          )
          .get()
      ).toEqual({ expiresAt: wait.nextRetryAt + ttl(), nextAttemptAt: wait.nextRetryAt });
    });

    it('lets a non-human delivery expire on its own deadline, without a wake error', async () => {
      seedInboxOwner();
      await parkAndSleep();
      // Queued first, so the hold the person's message brings applies to it too: parked, but its
      // own deadline is not stretched.
      const parentWake = await accept('Your subtask finished', {
        senderType: 'agent',
        senderId: 'task-child',
        sourceKind: 'parent_wakeup',
        sourceTaskId: 'task-child',
        ttlMs: 30 * MINUTE,
      });
      const ownDeadline = Date.now() + 30 * MINUTE;
      const person = await followUp('Please keep this');
      expect(delivery(parentWake.message.id)).toMatchObject({
        expiresAt: ownDeadline,
        nextAttemptAt: expect.any(Number),
      });
      expect(delivery(parentWake.message.id).nextAttemptAt).toBeGreaterThan(Date.now());

      vi.setSystemTime(Date.now() + HOUR);
      await runDeliveryAlarm();
      // Liveness: the alarm ran the expiry.
      expect(delivery(parentWake.message.id)).toMatchObject({
        state: 'expired',
        terminal: 'ttl_expired',
        expiresAt: ownDeadline,
      });
      expect(delivery(person.message.id).state).toBe('queued');
      expect(recovery.ensure).not.toHaveBeenCalled();
      expect(wakeAsks()).toEqual([]);
      expect(wakeMessages()).toEqual([]);
    });

    it('closes an open failed-wake item when a message finds the chat held', async () => {
      seedInboxOwner();
      const earlier = await inboxErrorsPort.fileWakeFailure(env as never, {
        projectId: PROJECT,
        sessionId: CHAT,
        createdByUserId: USER,
        topic: 'Ship it',
      });
      expect(earlier?.created).toBe(true);
      await parkAndSleep();
      await followUp('Any news?');
      expect(
        d1.prepare('SELECT status, answer_json AS answer FROM asks WHERE id = ?').get(earlier?.id)
      ).toEqual({ status: 'done', answer: '{"resolution":"superseded"}' });
      expect(hooks.scheduleSummarySync).toHaveBeenCalled();
    });

    it('control: an ordinary stalled wake with no hold still expires and files one wake error', async () => {
      seedInboxOwner();
      await sleepWorkspaceSession(env, {
        workspaceId: 'workspace-1',
        userId: USER,
        reason: 'explicit sleep',
      });
      const accepted = await followUp('Still there?');
      await runDeliveryAlarm();
      expect(recovery.ensure).toHaveBeenCalledOnce();
      expect(delivery(accepted.message.id).expiresAt).toBe(accepted.message.createdAt + ttl());
      vi.setSystemTime(Date.now() + 2 * HOUR);
      await runDeliveryAlarm();
      expect(delivery(accepted.message.id)).toMatchObject({
        state: 'expired',
        terminal: 'ttl_expired',
      });
      expect(wakeAsks()).toEqual([{ status: 'open' }]);
      expect(wakeMessages()).toHaveLength(1);
    });

    it('a blocked hold keeps the message until the snapshot expires and never claims a wake', async () => {
      seedInboxOwner();
      await rejectDistinctIncidents('limit-agent');
      expect(waitRow().phase).toBe('blocked');
      await sleepTheTask();
      // The reconciler presents the block, as in production (task asleep, no workspace).
      expect(await preserveProviderLimitWait(env, TASK, Date.now())).toBe(true);
      await useRealWake();
      const budget = () =>
        d1
          .prepare(
            'SELECT recovery_attempts AS attempts, recovery_status AS status, expires_at AS expiresAt FROM session_snapshots WHERE chat_session_id = ?'
          )
          .get(CHAT) as { attempts: number; status: string | null; expiresAt: string };
      const before = budget();

      const accepted = await followUp('Can you continue?');
      const keepUntil = Date.parse(before.expiresAt);
      expect(delivery(accepted.message.id)).toEqual({
        state: 'queued',
        terminal: null,
        expiresAt: keepUntil,
        nextAttemptAt: keepUntil,
      });
      for (const step of [2 * HOUR, DAY, 2 * DAY]) {
        vi.setSystemTime(Date.now() + step);
        await runDeliveryAlarm();
      }
      expect(delivery(accepted.message.id).state).toBe('queued');
      expect(recovery.ensure).not.toHaveBeenCalled();

      // A wake attempt anyway (a nudge from elsewhere): refused before the claim, no budget spent.
      sql.exec(
        'UPDATE session_inbox SET next_attempt_at = ? WHERE id = ?',
        Date.now(),
        accepted.message.id
      );
      await runDeliveryAlarm();
      expect(recovery.ensure).toHaveBeenCalledOnce();
      expect(recovery.start).not.toHaveBeenCalled();
      expect(budget()).toMatchObject({ attempts: before.attempts, status: before.status });
      expect(delivery(accepted.message.id)).toMatchObject({
        state: 'retry_wait',
        nextAttemptAt: keepUntil,
      });
      expect(wakeAsks()).toEqual([]);
      expect(wakeMessages()).toEqual([]);
      // The chat shows the hold instead: its banner reads the task's provider-limit admission.
      expect(d1.prepare('SELECT admission_state AS state FROM tasks WHERE id=?').get(TASK)).toEqual(
        { state: 'provider_limit_blocked' }
      );

      // Nobody resumed before the saved workspace expired: the person's message is really lost
      // now, so it is reported even though the hold is still there.
      vi.setSystemTime(keepUntil + 1);
      await runDeliveryAlarm();
      expect(delivery(accepted.message.id)).toMatchObject({
        state: 'expired',
        terminal: 'ttl_expired',
      });
      expect(waitRow().phase).toBe('blocked');
      expect(wakeAsks()).toEqual([{ status: 'open' }]);
      expect(wakeMessages()).toHaveLength(1);
    });
    it('an expired waiting hold is refused before the claim and recorded as blocked', async () => {
      seedInboxOwner();
      // A short known reset: the hold's deadline is 30 minutes after its retry time.
      const response = await callback({
        ...producedCallbacks[0].callback,
        providerLimitResetsAt: Date.now() + 20 * MINUTE,
      });
      expect(response.status).toBe(200);
      await sleepTheTask();
      const wait = waitRow();
      expect(wait.phase).toBe('waiting');
      await useRealWake();
      const budget = () =>
        d1
          .prepare(
            'SELECT recovery_attempts AS attempts, recovery_failed_at AS failedAt FROM session_snapshots WHERE chat_session_id = ?'
          )
          .get(CHAT) as { attempts: number; failedAt: string | null };
      const before = budget();

      // The deadline passes with no alarm having blocked the wait (a sleeping task is not swept).
      vi.setSystemTime(wait.deadlineAt + MINUTE);
      const accepted = await followUp('Are you back?');
      // The accept-time hold already parks it (the DO treats an expired wait as blocked); a wake
      // attempt from elsewhere (a nudge, a delayed schedule) must still not spend the budget.
      expect(delivery(accepted.message.id).nextAttemptAt).toBeGreaterThan(Date.now());
      sql.exec(
        'UPDATE session_inbox SET next_attempt_at = ? WHERE id = ?',
        Date.now(),
        accepted.message.id
      );
      await runDeliveryAlarm();

      expect(recovery.ensure).toHaveBeenCalledOnce();
      expect(recovery.start).not.toHaveBeenCalled();
      expect(budget().attempts).toBe(before.attempts);
      // Recorded and presented as blocked: the chat offers Resume.
      expect(waitRow().phase).toBe('blocked');
      expect(d1.prepare('SELECT admission_state AS state FROM tasks WHERE id=?').get(TASK)).toEqual(
        { state: 'provider_limit_blocked' }
      );
      // The person's message is kept (parked, not retried) and no wake error is filed.
      expect(delivery(accepted.message.id).state).toBe('retry_wait');
      expect(wakeAsks()).toEqual([]);
      expect(wakeMessages()).toEqual([]);
    });
  });
});
