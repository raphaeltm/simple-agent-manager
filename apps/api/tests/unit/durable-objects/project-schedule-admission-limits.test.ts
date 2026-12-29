import { runMigrations } from '@simple-agent-manager/project-data/internal/do/migrations';
import {
  boundedScheduleTaskLabel,
  type ProjectEventScheduleEnv,
  scheduleLimits,
} from '@simple-agent-manager/project-data/internal/do/project-event-schedules-config';
import {
  cancelSchedule,
  createSchedule,
} from '@simple-agent-manager/project-data/internal/do/project-event-schedules-storage';
import { normalizeScheduledAction } from '@simple-agent-manager/project-data/internal/do/project-event-schedules-validation';
import { resolveProjectEventLimits } from '@simple-agent-manager/project-data/internal/do/project-events-limits';
import {
  createWatch,
  revokeWatch,
  updateWatch,
} from '@simple-agent-manager/project-data/internal/do/project-standing-watches-storage';
import type { Env } from '@simple-agent-manager/project-data/internal/do/types';
import { PROJECT_EVENT_SCHEDULE_RETAINED_WINDOW_MS } from '@simple-agent-manager/shared';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import { validateReservedTaskSubmissionInput } from '../../../src/services/reserved-task-submission-intent';

const databases: Database.Database[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

function fixture(overrides: ProjectEventScheduleEnv = {}) {
  const db = new Database(':memory:');
  databases.push(db);
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      const statement = db.prepare(query);
      const rows = statement.reader ? statement.all(...bindings) : [];
      const changes = statement.reader ? 0 : statement.run(...bindings).changes;
      return {
        toArray: () => rows,
        rowsWritten: changes,
        [Symbol.iterator]: () => rows[Symbol.iterator](),
      };
    },
  } as unknown as SqlStorage;
  runMigrations(sql);
  const env = {
    PROJECT_EVENT_SCHEDULE_MAX_RETAINED_SCHEDULES: '2',
    PROJECT_EVENT_SCHEDULE_MAX_RETAINED_WATCHES: '2',
    ...overrides,
  } as Env;
  const now = Date.now();
  const action = {
    kind: 'start_session',
    prompt: 'Inspect the project',
    agentProfileId: null,
    skillId: null,
  };
  const scheduleRequest = (key: string, at = now) => ({
    action,
    dueAt: at + 60_000,
    displayTimezone: 'UTC',
    idempotencyKey: key,
  });
  const watchRequest = (key: string) => ({
    action,
    filter: { version: 1, source: 'github' },
    idempotencyKey: key,
  });
  const create = (key: string, at = now, firstAskedAt = at) =>
    db.transaction(() =>
      createSchedule(
        sql,
        env,
        'project',
        { userId: 'user', chatSessionId: null },
        scheduleRequest(key, firstAskedAt),
        at
      )
    )();
  const watch = (key: string, at = now) =>
    db.transaction(() => createWatch(sql, env, 'project', 'user', watchRequest(key), at))();
  return { db, sql, env, now, create, watch };
}

describe('schedule retained capacity and executable input', () => {
  it('recently cancelled schedules still count while replays and other projects remain available', () => {
    const f = fixture();
    for (const key of ['first', 'second']) {
      const created = f.create(key);
      f.db.transaction(() =>
        cancelSchedule(f.sql, f.env, 'project', created.schedule.id, { expectedVersion: 1 }, f.now)
      )();
    }
    expect(() => f.create('third')).toThrow('Too many schedules created in the last 24 hours');
    expect(f.create('first')).toMatchObject({ idempotent: true, schedule: { state: 'cancelled' } });
    expect(() =>
      createSchedule(
        f.sql,
        f.env,
        'other',
        { userId: 'user', chatSessionId: null },
        {
          action: { kind: 'start_session', prompt: 'Check' },
          dueAt: f.now + 1000,
          displayTimezone: 'UTC',
          idempotencyKey: 'third',
        },
        f.now
      )
    ).not.toThrow();
  });

  it('recently revoked watches still count without breaking idempotency', () => {
    const f = fixture();
    for (const key of ['first', 'second']) {
      const created = f.watch(key);
      f.db.transaction(() =>
        revokeWatch(f.sql, f.env, 'project', created.watch.id, { expectedVersion: 1 }, f.now)
      )();
    }
    expect(() => f.watch('third')).toThrow(
      'Too many standing watches created in the last 24 hours'
    );
    expect(f.watch('first')).toMatchObject({ idempotent: true, watch: { state: 'revoked' } });
  });

  it('finished schedules and watches older than the window no longer block new ones', () => {
    const f = fixture();
    for (const key of ['first', 'second']) {
      const schedule = f.create(key).schedule;
      const watch = f.watch(key).watch;
      f.db.transaction(() => {
        cancelSchedule(f.sql, f.env, 'project', schedule.id, { expectedVersion: 1 }, f.now);
        revokeWatch(f.sql, f.env, 'project', watch.id, { expectedVersion: 1 }, f.now);
      })();
    }
    const justBefore = f.now + PROJECT_EVENT_SCHEDULE_RETAINED_WINDOW_MS - 1;
    expect(() => f.create('third', justBefore)).toThrow('Too many schedules created');
    expect(() => f.watch('third', justBefore)).toThrow('Too many standing watches created');

    const later = f.now + PROJECT_EVENT_SCHEDULE_RETAINED_WINDOW_MS;
    expect(f.create('third', later)).toMatchObject({ changed: true, idempotent: false });
    expect(f.watch('third', later)).toMatchObject({ changed: true, idempotent: false });
    // The old records are still there, so a repeated create still finds the first result.
    expect(f.create('first', later, f.now)).toMatchObject({
      idempotent: true,
      schedule: { state: 'cancelled' },
    });
    expect(f.watch('first', later)).toMatchObject({
      idempotent: true,
      watch: { state: 'revoked' },
    });
    expect(f.db.prepare('SELECT id FROM project_schedules').all()).toHaveLength(3);
  });

  it('open schedules and watches older than the window stay bounded by the active limits', () => {
    const f = fixture({
      PROJECT_EVENT_SCHEDULE_MAX_SCHEDULES: '1',
      PROJECT_EVENT_SCHEDULE_MAX_WATCHES: '1',
    });
    f.create('first');
    f.watch('first');
    const later = f.now + 2 * PROJECT_EVENT_SCHEDULE_RETAINED_WINDOW_MS;
    expect(() => f.create('second', later)).toThrow('Active schedule capacity reached');
    expect(() => f.watch('second', later)).toThrow('Standing watch capacity reached');
  });

  it('preserves the independent active capacity limit', () => {
    const f = fixture({
      PROJECT_EVENT_SCHEDULE_MAX_SCHEDULES: '1',
      PROJECT_EVENT_SCHEDULE_MAX_WATCHES: '1',
    });
    f.create('first');
    expect(() => f.create('second')).toThrow('Active schedule capacity reached');
    f.watch('first');
    expect(() => f.watch('second')).toThrow('Standing watch capacity reached');
  });

  it('rejects an otherwise byte-valid new-session prompt before persistence and on watch updates', () => {
    const f = fixture({ MAX_TASK_MESSAGE_LENGTH: '8' });
    expect(() => f.create('long')).toThrow('8 characters or fewer');
    expect(() => f.watch('long')).toThrow('8 characters or fewer');
    const other = fixture();
    const watch = other.watch('existing');
    expect(() =>
      updateWatch(
        other.sql,
        { ...other.env, MAX_TASK_MESSAGE_LENGTH: '8' },
        'project',
        watch.watch.id,
        {
          expectedVersion: 1,
          action: { kind: 'start_session', prompt: 'a'.repeat(9) },
        },
        other.now
      )
    ).toThrow('8 characters or fewer');
    expect(f.db.prepare('SELECT id FROM project_schedules').all()).toHaveLength(0);
  });

  it('accepts task-boundary prompts and bounded labels through the actual reserved input validator', () => {
    expect(() =>
      normalizeScheduledAction(
        { kind: 'start_session', prompt: 'a'.repeat(20_000) },
        scheduleLimits({}),
        resolveProjectEventLimits({})
      )
    ).toThrow('16000 characters or fewer');
    const env = {
      MAX_TASK_MESSAGE_LENGTH: '24',
      RESERVED_TASK_BRANCH_NAME_SEED_MAX_LENGTH: '12',
      RESERVED_TASK_SOURCE_DISPLAY_NAME_MAX_LENGTH: '10',
    };
    const limits = scheduleLimits(env);
    const action = normalizeScheduledAction(
      { kind: 'start_session', prompt: 'a'.repeat(24) },
      limits,
      resolveProjectEventLimits({})
    );
    const reason = 'A complete detailed schedule reason';
    const label = boundedScheduleTaskLabel(env, reason);
    expect(label).toBe(reason.slice(0, 10));
    expect(
      validateReservedTaskSubmissionInput(
        {
          identities: {
            taskId: 'task',
            chatSessionId: 'chat',
            initialMessageId: 'message',
            initialStatusEventId: 'status',
          },
          projectId: 'project',
          userId: 'user',
          prompt: action.prompt,
          branchNameSeed: label,
          agentProfileId: null,
          skillId: null,
          taskMode: 'conversation',
          vmSizeOverride: null,
          source: {
            kind: 'schedule',
            sourceId: 'schedule',
            sourceExecutionId: 'schedule',
            triggeredBy: 'cron',
            displayName: label,
            repositoryAccessFlow: 'scheduled-action',
            initialStatusReason: 'Scheduled action admitted',
            initialStatusActorType: 'system',
            initialStatusActorId: 'user',
          },
        },
        env
      )
    ).toBeNull();
    expect(() =>
      normalizeScheduledAction(
        { kind: 'start_session', prompt: 'a'.repeat(25) },
        limits,
        resolveProjectEventLimits({})
      )
    ).toThrow('24 characters or fewer');
    expect(() =>
      normalizeScheduledAction(
        { kind: 'message_session', sessionId: 'chat', prompt: 'a'.repeat(25) },
        limits,
        resolveProjectEventLimits({})
      )
    ).not.toThrow();
  });
});
