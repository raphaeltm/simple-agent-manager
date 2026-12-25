/**
 * A change to an inbox task refreshes the open inbox of everyone who sees it, before and after
 * the change (`signalAskAudience`, called from `recordActivity`). Real operations on a real SQL
 * engine, so the audience query's predicates are evaluated, not mocked (rule 28).
 */
import type { OperationContext } from '@simple-agent-manager/operations';
import { claimTask, reassignTask, setTaskStep } from '@simple-agent-manager/operations';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { createOperationPorts } from '../../../src/operation-ports';
import { createAllSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

let sqlite: Database.Database;
let env: Env;
let signal: ReturnType<typeof vi.fn>;

function insert(table: string, row: Record<string, unknown>) {
  const keys = Object.keys(row);
  sqlite
    .prepare(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`)
    .run(...Object.values(row));
}

function ctx(userId: string): OperationContext {
  const ports = createOperationPorts(env);
  ports.inbox.signalInboxChanged = signal;
  ports.inboxTasks.admitEvent = vi.fn().mockResolvedValue(true);
  ports.inboxTasks.notifyAssigned = vi.fn().mockResolvedValue(undefined);
  return {
    env,
    ports,
    actor: { userId, via: 'session', scopes: new Set(['sam.read', 'sam.write']) },
    requestId: 'test',
  } as unknown as OperationContext;
}

function task(id: string, assignee: string | null) {
  insert('asks', {
    id,
    project_id: 'p',
    source_session_id: 'chat',
    source_task_id: 'task',
    assignee_kind: assignee ? 'user' : 'team',
    assignee_user_id: assignee,
    kind: 'task',
    blocking: 0,
    status: 'open',
    title: 'Rotate the key',
    steps_json: JSON.stringify(['Rotate']),
    created_at: 1000,
    updated_at: 1000,
  });
}

/** Everyone signalled by the last call, sorted. */
const lastAudience = () => [...((signal.mock.lastCall?.[1] as string[]) ?? [])].sort();

beforeEach(() => {
  sqlite = new Database(':memory:');
  createAllSchemaTables(sqlite, schema);
  for (const id of ['owner', 'mate', 'third', 'stranger'])
    insert('users', { id, name: id, email: `${id}@x.test`, role: 'user', status: 'active' });
  insert('projects', { id: 'p', user_id: 'owner', name: 'Project' });
  insert('projects', { id: 'other', user_id: 'stranger', name: 'Other' });
  for (const id of ['owner', 'mate', 'third'])
    insert('project_members', { project_id: 'p', user_id: id, role: 'owner', status: 'active' });
  // A removed member and another project's member never see this project's items.
  insert('users', {
    id: 'gone',
    name: 'gone',
    email: 'gone@x.test',
    role: 'user',
    status: 'active',
  });
  insert('project_members', { project_id: 'p', user_id: 'gone', role: 'owner', status: 'removed' });
  insert('project_members', {
    project_id: 'other',
    user_id: 'stranger',
    role: 'owner',
    status: 'active',
  });
  env = { DATABASE: createSqliteD1(sqlite), BASE_DOMAIN: 'example.test' } as unknown as Env;
  signal = vi.fn().mockResolvedValue(undefined);
});

afterEach(() => sqlite.close());

describe('inbox task changes signal everyone who sees the task', () => {
  it('a step on a team task reaches every active member, and no one else', async () => {
    task('t', null);
    await setTaskStep(ctx('mate'), { projectId: 'p', askId: 't', index: 0, done: true });
    expect(signal).toHaveBeenCalledOnce();
    expect(signal.mock.lastCall?.[0]).toBe('p');
    expect(lastAudience()).toEqual(['mate', 'owner', 'third']);
  });

  it('a step on a person’s task reaches only that person', async () => {
    task('t', 'owner');
    await setTaskStep(ctx('owner'), { projectId: 'p', askId: 't', index: 0, done: true });
    expect(lastAudience()).toEqual(['owner']);
  });

  it('handing a person’s task to a teammate reaches both of them', async () => {
    task('t', 'owner');
    await reassignTask(ctx('owner'), { projectId: 'p', askId: 't', assigneeUserId: 'mate' });
    expect(lastAudience()).toEqual(['mate', 'owner']);
  });

  it('handing a team task to one person reaches the whole team it left', async () => {
    task('t', null);
    await reassignTask(ctx('mate'), { projectId: 'p', askId: 't', assigneeUserId: 'mate' });
    expect(lastAudience()).toEqual(['mate', 'owner', 'third']);
  });

  it('in a request, the step responds without waiting for the signal, which runs after it', async () => {
    task('t', null);
    let release!: () => void;
    signal.mockReturnValue(new Promise<void>((resolve) => (release = resolve)));
    const background: Promise<unknown>[] = [];
    const request = {
      ...ctx('mate'),
      execCtx: {
        waitUntil: (p: Promise<unknown>) => background.push(p),
        passThroughOnException() {},
      },
    } as unknown as OperationContext;
    // Resolves while the NotificationService RPC is still pending.
    const detail = await setTaskStep(request, { projectId: 'p', askId: 't', index: 0, done: true });
    expect(detail).toBeTruthy();
    expect(background).toHaveLength(1);
    release();
    await Promise.all(background);
    expect(lastAudience()).toEqual(['mate', 'owner', 'third']);
  });

  it('taking a team task reaches every member', async () => {
    task('t', null);
    await claimTask(ctx('third'), { projectId: 'p', askId: 't' });
    expect(lastAudience()).toEqual(['mate', 'owner', 'third']);
  });
});
