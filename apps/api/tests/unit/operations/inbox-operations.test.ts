/**
 * Inbox operations on a real SQL engine (`.claude/rules/28`, `.claude/rules/11`): the list read,
 * single-item binding, and the `asks` compare-and-set writes run against SQLite with the shipped
 * 0245 migration. Attack cases are paired with owner controls; only the ProjectData prompt
 * delivery (the agent's notice) and the session-access lookup are replaced.
 */
import { type OperationContext, OperationError } from '@simple-agent-manager/operations';
import {
  answerInboxItem,
  archiveInboxItem,
  countInbox,
  createAsk,
  getInboxItem,
  listInbox,
  resolveSystemError,
  samInboxItemGet,
} from '@simple-agent-manager/operations';
import Database from 'better-sqlite3';
import * as v from 'valibot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const edges = vi.hoisted(() => ({ acceptPromptDelivery: vi.fn() }));
vi.mock('../../../src/services/project-data', async () => ({
  ...(await vi.importActual<typeof import('../../../src/services/project-data')>(
    '../../../src/services/project-data'
  )),
  acceptPromptDelivery: edges.acceptPromptDelivery,
}));

import { inboxItemsSql } from '@simple-agent-manager/operations/internal/inbox-list-core';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { createOperationPorts } from '../../../src/operation-ports';
import { runInboxAskSweep } from '../../../src/services/inbox/sweep';
import {
  applySqliteMigration,
  createAllSchemaTables,
  createSqliteD1,
} from '../../helpers/sqlite-d1';

const P1 = 'proj-1';
const P2 = 'proj-2';
let sqlite: Database.Database;
let env: Env;

function ctx(userId: string, via: OperationContext['actor']['via'] = 'web'): OperationContext {
  return {
    env,
    ports: createOperationPorts(env),
    actor: { userId, via, scopes: new Set(['sam.read', 'sam.write']) },
    requestId: 'test',
  };
}

function secretRequest(id: string, requester = 'owner') {
  insert('runtime_secret_requests', {
    id,
    project_id: P1,
    env_key: `KEY_${id.toUpperCase()}`,
    reason: 'Need it',
    status: 'pending',
    requester_user_id: requester,
    requesting_task_id: 'task-1',
    requesting_authority_task_id: 'task-1',
    requesting_chat_session_id: 'chat-1',
    expires_at: Date.now() + 3_600_000,
    created_at: Date.now(),
    updated_at: Date.now(),
  });
}

function approval(id: string) {
  insert('operations_action_approvals', {
    id,
    action: 'restart_vm_agent',
    target_type: 'node',
    target_id: 'node-1',
    reason: 'It is wedged',
    requesting_project_id: P1,
    requesting_task_id: 'task-1',
    requesting_authority_task_id: 'task-1',
    requesting_session_id: 'chat-1',
    requester_user_id: 'owner',
    status: 'pending',
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    created_at: new Date().toISOString(),
  });
}

function insert(table: string, row: Record<string, unknown>) {
  const keys = Object.keys(row);
  sqlite
    .prepare(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`)
    .run(...Object.values(row));
}

let clock = 1_000;
function ask(id: string, row: Record<string, unknown> = {}) {
  clock += 1;
  insert('asks', {
    id,
    project_id: P1,
    assignee_kind: 'user',
    assignee_user_id: 'owner',
    kind: 'review',
    blocking: 0,
    title: `Title ${id}`,
    status: 'open',
    created_at: clock,
    updated_at: clock,
    ...row,
  });
}

function summary(
  id: string,
  projectId: string,
  creator: string,
  extra: Record<string, unknown> = {}
) {
  clock += 1;
  insert('session_summaries', {
    id,
    project_id: projectId,
    user_id: 'owner',
    created_by_user_id: creator,
    status: 'active',
    started_at: clock,
    updated_at: clock,
    attention_json: JSON.stringify({
      markerId: `m-${id}`,
      kind: 'needs_input',
      createdAt: clock,
      expiresAt: null,
      reason: `Question in ${id}?`,
      options: [],
      ...extra,
    }),
  });
}

function askRow(id: string) {
  return sqlite.prepare('SELECT * FROM asks WHERE id = ?').get(id) as Record<string, unknown>;
}

beforeEach(() => {
  clock = 1_000;
  edges.acceptPromptDelivery.mockReset().mockResolvedValue({ message: { id: 'd' } });
  sqlite = new Database(':memory:');
  createAllSchemaTables(sqlite, schema);
  // The shipped migration, not the drizzle mirror: its partial unique index is under test.
  sqlite.exec('DROP TABLE ask_activity');
  sqlite.exec('DROP TABLE asks');
  applySqliteMigration(
    sqlite,
    new URL('../../../src/db/migrations/0245_asks.sql', import.meta.url)
  );
  applySqliteMigration(
    sqlite,
    new URL('../../../src/db/migrations/0247_asks_questions.sql', import.meta.url)
  );
  applySqliteMigration(
    sqlite,
    new URL('../../../src/db/migrations/0248_asks_system_errors.sql', import.meta.url)
  );
  applySqliteMigration(
    sqlite,
    new URL('../../../src/db/migrations/0254_ask_activity_human_tasks.sql', import.meta.url)
  );
  for (const [id, role] of [
    ['owner', 'user'],
    ['colleague', 'user'],
    ['viewer', 'user'],
    ['outsider', 'user'],
    ['admin', 'superadmin'],
  ])
    insert('users', { id, email: `${id}@x.test`, name: id, role, status: 'active' });
  insert('projects', { id: P1, user_id: 'owner', name: 'One', repository: 'o/one' });
  insert('projects', { id: P2, user_id: 'outsider', name: 'Two', repository: 'o/two' });
  for (const [project, user, role] of [
    [P1, 'owner', 'owner'],
    [P1, 'colleague', 'maintainer'],
    [P1, 'viewer', 'viewer'],
    [P1, 'admin', 'admin'],
    [P2, 'outsider', 'owner'],
  ])
    insert('project_members', { project_id: project, user_id: user, role, status: 'active' });
  insert('tasks', {
    id: 'task-1',
    project_id: P1,
    user_id: 'owner',
    title: 'Task',
    status: 'in_progress',
    chat_session_id: 'chat-1',
  });
  env = {
    DATABASE: createSqliteD1(sqlite),
    BASE_DOMAIN: 'example.test',
    DURABLE_PROMPT_DELIVERY_ENABLED: 'true',
    ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  } as unknown as Env;
  // The runtime-variable upsert converges on this unique index, which the schema helper omits.
  sqlite.exec(
    'CREATE UNIQUE INDEX idx_project_runtime_env_project_key ON project_runtime_env_vars (project_id, env_key)'
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  sqlite.close();
});

const refs = (result: { items: { ref: string }[] }) => result.items.map((item) => item.ref);

describe('inbox list tenancy', () => {
  it('lists my asks and my chats only, in projects where I am an active member', async () => {
    ask('mine');
    ask('colleagues', { assignee_user_id: 'colleague' });
    // A stale assignment in a project the owner does not belong to.
    ask('foreign', { project_id: P2 });
    summary('my-chat', P1, 'owner');
    summary('colleague-chat', P1, 'colleague');
    summary('foreign-chat', P2, 'owner');

    expect(refs(await listInbox(ctx('owner'), {}))).toEqual(
      expect.arrayContaining(['ask:mine', 'attention:my-chat:m-my-chat'])
    );
    expect(refs(await listInbox(ctx('owner'), {}))).toHaveLength(2);
    // Owner control on the other side of the same fixture.
    expect(refs(await listInbox(ctx('colleague'), {})).sort()).toEqual([
      'ask:colleagues',
      'attention:colleague-chat:m-colleague-chat',
    ]);
    // Membership ends: the items go with it.
    sqlite.prepare("UPDATE project_members SET status = 'removed' WHERE user_id = 'owner'").run();
    expect(refs(await listInbox(ctx('owner'), {}))).toEqual([]);
  });

  it('a project-scoped list stays in its project and refuses a non-member', async () => {
    ask('mine');
    summary('my-chat', P1, 'owner');
    expect(refs(await listInbox(ctx('owner'), { projectId: P1 }))).toHaveLength(2);
    expect(refs(await listInbox(ctx('owner'), { projectId: P2 }))).toEqual([]);
  });

  it('shows approvals only to an active superadmin member, and secrets to the requester', async () => {
    const future = new Date(Date.now() + 3_600_000).toISOString();
    insert('operations_action_approvals', {
      id: 'appr',
      action: 'restart_vm_agent',
      target_type: 'node',
      target_id: 'node-1',
      reason: 'It is wedged',
      requesting_project_id: P1,
      requesting_task_id: 'task-1',
      requesting_authority_task_id: 'task-1',
      requesting_session_id: 'chat-1',
      requester_user_id: 'owner',
      status: 'pending',
      expires_at: future,
      created_at: new Date().toISOString(),
    });
    insert('runtime_secret_requests', {
      id: 'sec',
      project_id: P1,
      env_key: 'API_KEY',
      reason: 'Need it',
      status: 'pending',
      requester_user_id: 'owner',
      requesting_task_id: 'task-1',
      requesting_authority_task_id: 'task-1',
      requesting_chat_session_id: 'chat-1',
      expires_at: Date.now() + 3_600_000,
      created_at: Date.now(),
      updated_at: Date.now(),
    });
    expect(refs(await listInbox(ctx('admin'), {}))).toEqual(['approval:appr']);
    expect(refs(await listInbox(ctx('owner'), {}))).toEqual(['secret:sec']);
    expect(refs(await listInbox(ctx('colleague'), {}))).toEqual([]);
    // A superadmin who is not a member of the requesting project does not see it.
    sqlite.prepare("DELETE FROM project_members WHERE user_id = 'admin'").run();
    expect(refs(await listInbox(ctx('admin'), {}))).toEqual([]);
  });

  it('a viewer sees an item assigned to them but cannot act, and the count follows canAct', async () => {
    ask('for-viewer', { assignee_user_id: 'viewer', blocking: 1 });
    const viewer = await listInbox(ctx('viewer'), { filter: 'blocking' });
    expect(viewer.items[0]).toMatchObject({ ref: 'ask:for-viewer', canAct: false });
    expect(refs(await listInbox(ctx('viewer'), {}))).toEqual([]);
    expect(await countInbox(ctx('viewer'), {})).toEqual({ needsYou: 0, blocking: 0 });
    ask('blocking', { blocking: 1 });
    ask('plain');
    expect(await countInbox(ctx('owner'), {})).toEqual({ needsYou: 2, blocking: 1 });
  });
});

describe('inbox list shape', () => {
  it('sorts live deadlines first, then blocking, then the rest, with a chat’s items stacked', async () => {
    ask('rest-old');
    ask('blocking-a', { blocking: 1, source_session_id: 'chat-a', source_task_id: 'task-1' });
    ask('blocking-b', { blocking: 1, source_session_id: 'chat-b', source_task_id: 'task-1' });
    ask('blocking-a2', { blocking: 1, source_session_id: 'chat-a', source_task_id: 'task-1' });
    summary('perm-chat', P1, 'owner', {
      source: 'acp_interaction',
      reason: 'acp_interaction_pending',
      interactionId: 'i-1',
      interactionKind: 'permission',
    });
    ask('rest-new');
    const result = await listInbox(ctx('owner'), {});
    expect(refs(result)).toEqual([
      'attention:perm-chat:m-perm-chat',
      'ask:blocking-a',
      'ask:blocking-a2',
      'ask:blocking-b',
      'ask:rest-old',
      'ask:rest-new',
    ]);
    expect(result.items[0]).toMatchObject({
      kind: 'permission',
      answerSpec: { type: 'interaction', interactionId: 'i-1', interactionKind: 'permission' },
    });
  });

  it('filters tasks, reviews and archived', async () => {
    ask('task', { kind: 'task' });
    ask('review');
    ask('gone', { status: 'archived' });
    expect(refs(await listInbox(ctx('owner'), { filter: 'tasks' }))).toEqual(['ask:task']);
    expect(refs(await listInbox(ctx('owner'), { filter: 'reviews' }))).toEqual(['ask:review']);
    expect(refs(await listInbox(ctx('owner'), { filter: 'archived' }))).toEqual(['ask:gone']);
  });

  it('pages through every item once with the cursor', async () => {
    for (let index = 0; index < 7; index += 1) ask(`a${index}`);
    summary('chat-q', P1, 'owner');
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await listInbox(ctx('owner'), { limit: 3, cursor });
      seen.push(...refs(page));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toHaveLength(8);
    expect(new Set(seen).size).toBe(8);
  });

  // Archived reads like an email archive: what was handled last is on top (Raphaël, 2026-12-24).
  // The open filters keep their oldest-first order (the control in each case below).
  describe('archived is newest activity first', () => {
    const closed = (at: number) => ({
      status: 'archived',
      resolved_at: at,
      updated_at: at,
      resolved_by_user_id: 'owner',
    });

    it('lists the last archived item first, whatever order the items were created in', async () => {
      ask('archived-first', closed(5_000));
      ask('archived-last', closed(9_000));
      ask('answered-between', { ...closed(7_000), status: 'answered' });
      expect(refs(await listInbox(ctx('owner'), { filter: 'archived' }))).toEqual([
        'ask:archived-last',
        'ask:answered-between',
        'ask:archived-first',
      ]);
      // Control: an open filter still lists oldest first.
      ask('open-old');
      ask('open-new');
      expect(refs(await listInbox(ctx('owner'), { filter: 'reviews' }))).toEqual([
        'ask:open-old',
        'ask:open-new',
      ]);
    });

    it('ranks an item waiting on the agent by when the person replied', async () => {
      ask('archived-recently', closed(6_000));
      ask('replied-later', { source_session_id: 'chat-r' });
      insert('inbox_replies', {
        project_id: P1,
        item_ref: 'ask:replied-later',
        user_id: 'owner',
        message_id: 'msg-1',
        replied_at: 8_000,
        delivery_state: 'delivered',
      });
      ask('archived-long-ago', closed(2_000));
      expect(refs(await listInbox(ctx('owner'), { filter: 'archived' }))).toEqual([
        'ask:replied-later',
        'ask:archived-recently',
        'ask:archived-long-ago',
      ]);
    });

    it('keeps a chat together, placed by its newest item, newest first inside it', async () => {
      ask('chat-old-1', { ...closed(3_000), source_session_id: 'chat-a' });
      ask('alone', closed(5_000));
      ask('chat-new-2', { ...closed(8_000), source_session_id: 'chat-a' });
      expect(refs(await listInbox(ctx('owner'), { filter: 'archived' }))).toEqual([
        'ask:chat-new-2',
        'ask:chat-old-1',
        'ask:alone',
      ]);
    });

    it('keeps an archived problem in place when it recovers later', async () => {
      // A recovery writes `updated_at` on a row that is already archived (resolveSystemError);
      // the archive orders by when the person closed it, so the problem stays where it was.
      ask('problem', {
        ...closed(2_000),
        kind: 'error',
        dedupe_key: 'error:task:task-1',
        answer_spec_json: JSON.stringify({
          type: 'actions',
          actions: [{ id: 'retry', label: 'Retry' }],
        }),
      });
      ask('archived-since', closed(5_000));
      await expect(
        resolveSystemError(
          { env },
          { projectId: P1, source: 'task', subjectId: 'task-1', resolution: 'recovered' }
        )
      ).resolves.toBe(1);
      expect(Number(askRow('problem').updated_at)).toBeGreaterThan(5_000);
      const page = await listInbox(ctx('owner'), { filter: 'archived' });
      expect(refs(page)).toEqual(['ask:archived-since', 'ask:problem']);
      expect(page.items.find((item) => item.ref === 'ask:problem')?.activityAt).toBe(
        new Date(2_000).toISOString()
      );
    });

    it('counts the agent acting on your reply after you archived the item', async () => {
      // Replies are only accepted on open items (inbox-reply-core.ts): reply, then archive, then
      // the agent acts on the reply later.
      ask('replied-after', { ...closed(1_000), source_session_id: 'chat-x' });
      insert('inbox_replies', {
        project_id: P1,
        item_ref: 'ask:replied-after',
        user_id: 'owner',
        message_id: 'msg-x',
        replied_at: 600,
        agent_acted_at: 9_500,
        delivery_state: 'delivered',
      });
      ask('archived-between', closed(6_000));
      const page = await listInbox(ctx('owner'), { filter: 'archived' });
      expect(refs(page)).toEqual(['ask:replied-after', 'ask:archived-between']);
      expect(page.items[0]?.activityAt).toBe(new Date(9_500).toISOString());
    });

    it('pages through more archived items than one page, newest first, each once', async () => {
      // a10 is created first and archived first, a00 created last and archived last, so the
      // oldest-first order lists them in exactly the reverse of the archive order.
      for (let index = 10; index >= 0; index -= 1)
        ask(`a${String(index).padStart(2, '0')}`, closed(20_000 - index * 100));
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await listInbox(ctx('owner'), { filter: 'archived', limit: 4, cursor });
        seen.push(...refs(page));
        cursor = page.nextCursor ?? undefined;
        pages += 1;
      } while (cursor);
      expect(pages).toBe(3);
      expect(seen).toEqual(
        Array.from({ length: 11 }, (_, index) => `ask:a${String(index).padStart(2, '0')}`)
      );
    });
  });

  it('skips one malformed row and keeps the others; an all-bad page is empty, not an error', async () => {
    ask('good-1');
    ask('bad', { kind: 'not-a-kind' });
    ask('bad-links', { links_json: '{not json' });
    ask('good-2');
    const result = await listInbox(ctx('owner'), {});
    expect(refs(result)).toEqual(['ask:good-1', 'ask:good-2']);
    expect(result.skipped).toBe(2);
    sqlite.prepare("DELETE FROM asks WHERE id LIKE 'good%'").run();
    await expect(listInbox(ctx('owner'), {})).resolves.toMatchObject({ items: [], skipped: 2 });
  });
});

describe('inbox single item binding', () => {
  it('answers the same not-found for a missing item and a foreign one', async () => {
    ask('foreign', { project_id: P2, assignee_user_id: 'outsider' });
    ask('mine');
    const missing = getInboxItem(ctx('owner'), { projectId: P1, ref: 'ask:nope' });
    const foreign = getInboxItem(ctx('owner'), { projectId: P1, ref: 'ask:foreign' });
    await expect(missing).rejects.toMatchObject({
      code: 'not_found',
      message: 'Inbox item not found',
    });
    await expect(foreign).rejects.toMatchObject({
      code: 'not_found',
      message: 'Inbox item not found',
    });
    // A ref shape this build does not issue is also just not found.
    await expect(
      getInboxItem(ctx('owner'), { projectId: P1, ref: 'ask:../x' })
    ).rejects.toMatchObject({ code: 'not_found' });
    // Owner control.
    await expect(
      getInboxItem(ctx('owner'), { projectId: P1, ref: 'ask:mine' })
    ).resolves.toMatchObject({
      item: { ref: 'ask:mine', canAct: true },
    });
    // Another member's item is invisible to me.
    await expect(
      getInboxItem(ctx('colleague'), { projectId: P1, ref: 'ask:mine' })
    ).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('inbox item context: what the chat stored beside a message', () => {
  const stored = { samNotice: { headline: 'HEADLINE-ONLY-THE-APP-MAY-READ' } };
  const message = (id: string) => ({
    id,
    role: 'user' as const,
    content: id,
    createdAt: 1,
    truncated: false,
    toolMetadata: stored,
    toolMetadataOmitted: true,
  });

  /** A port that returns stored metadata on both sides of the ask whether asked for it or not. */
  function withLeakyPort() {
    ask('ctx', { source_session_id: 'chat-1', source_task_id: 'task-1' });
    const c = ctx('owner');
    const asked: unknown[] = [];
    c.ports.inbox.context = async (input) => {
      asked.push(input.rowMetadata);
      return {
        before: [message('before-1')],
        since: { messages: [message('since-1')], activityCount: 0, truncated: false },
      };
    };
    return { c, asked };
  }

  it('never reaches a model, on either side of the ask, even if the port returns it', async () => {
    const { c, asked } = withLeakyPort();

    const forModel = await samInboxItemGet.run(
      c,
      v.parse(samInboxItemGet.input, { projectId: P1, ref: 'ask:ctx', context: true })
    );

    // The port is not asked for it, and what it returned anyway is taken out.
    expect(asked).toEqual([false]);
    expect(forModel.context?.before.map((entry) => entry.id)).toEqual(['before-1']);
    expect(forModel.context?.since.messages.map((entry) => entry.id)).toEqual(['since-1']);
    const text = JSON.stringify(forModel.context);
    expect(text).not.toContain('toolMetadata');
    expect(text).not.toContain(stored.samNotice.headline);
  });

  it("reaches the app's own read, which asks for it", async () => {
    const { c, asked } = withLeakyPort();

    const forApp = await getInboxItem(
      c,
      { projectId: P1, ref: 'ask:ctx', context: true },
      { contextRowMetadata: true }
    );

    expect(asked).toEqual([true]);
    expect(forApp.context?.before[0]?.toolMetadata).toEqual(stored);
    expect(forApp.context?.since.messages[0]).toMatchObject({
      toolMetadata: stored,
      toolMetadataOmitted: true,
    });
  });
});

describe('inbox project binding for a member of both projects', () => {
  it('an item of one project is not reachable through the other project', async () => {
    insert('project_members', {
      project_id: P2,
      user_id: 'owner',
      role: 'owner',
      status: 'active',
    });
    ask('in-p2', { project_id: P2 });
    await expect(
      getInboxItem(ctx('owner'), { projectId: P1, ref: 'ask:in-p2' })
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      archiveInboxItem(ctx('owner'), { projectId: P1, ref: 'ask:in-p2' })
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(askRow('in-p2').status).toBe('open');
    // Owner control: through its own project it is found and archivable.
    await expect(
      archiveInboxItem(ctx('owner'), { projectId: P2, ref: 'ask:in-p2' })
    ).resolves.toMatchObject({ outcome: 'archived' });
  });
});

describe('inbox asks writes', () => {
  it('a foreign-project archive changes nothing; the owner archive closes it', async () => {
    ask('target');
    // An outsider names their own project and the target's id.
    await expect(
      archiveInboxItem(ctx('outsider'), { projectId: P2, ref: 'ask:target' })
    ).rejects.toMatchObject({ code: 'not_found' });
    // A member of the project who is not the assignee.
    await expect(
      archiveInboxItem(ctx('colleague'), { projectId: P1, ref: 'ask:target' })
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(askRow('target')).toMatchObject({ status: 'open', resolved_by_user_id: null });
    await expect(
      archiveInboxItem(ctx('owner'), { projectId: P1, ref: 'ask:target' })
    ).resolves.toMatchObject({ outcome: 'archived' });
    expect(askRow('target')).toMatchObject({ status: 'archived', resolved_by_user_id: 'owner' });
  });

  it('two concurrent answers: exactly one wins', async () => {
    ask('race', { kind: 'question', answer_spec_json: JSON.stringify({ type: 'text' }) });
    const results = await Promise.allSettled([
      answerInboxItem(ctx('owner'), { projectId: P1, ref: 'ask:race', answer: 'first' }),
      answerInboxItem(ctx('owner'), { projectId: P1, ref: 'ask:race', answer: 'second' }),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({
      reason: { code: 'conflict' },
    });
    expect(askRow('race').status).toBe('answered');
  });

  it('answer versus archive: exactly one wins', async () => {
    ask('race', { kind: 'question', answer_spec_json: JSON.stringify({ type: 'text' }) });
    const results = await Promise.allSettled([
      answerInboxItem(ctx('owner'), { projectId: P1, ref: 'ask:race', answer: 'yes' }),
      archiveInboxItem(ctx('owner'), { projectId: P1, ref: 'ask:race' }),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(['answered', 'archived']).toContain(askRow('race').status);
  });

  it('a stale read cannot close an item another writer already closed (compare-and-set)', async () => {
    ask('stale', { kind: 'task' });
    // Close it behind the operation's back, then let the operation act on what it read.
    const original = env.DATABASE.prepare.bind(env.DATABASE);
    let closed = false;
    vi.spyOn(env.DATABASE, 'prepare').mockImplementation((query: string) => {
      if (!closed && query.trimStart().startsWith('UPDATE asks')) {
        closed = true;
        sqlite.prepare("UPDATE asks SET status = 'archived' WHERE id = 'stale'").run();
      }
      return original(query);
    });
    await expect(
      answerInboxItem(ctx('owner'), { projectId: P1, ref: 'ask:stale' })
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(askRow('stale').status).toBe('archived');
  });

  it('a notice that cannot be queued leaves notified_at NULL and the sweep retries it', async () => {
    ask('notice', { source_session_id: 'chat-1', source_task_id: 'task-1' });
    edges.acceptPromptDelivery.mockRejectedValueOnce(new Error('DO unavailable'));
    const c = ctx('owner');
    c.ports.inbox.authorizeAnswerWake = vi.fn().mockResolvedValue(undefined);
    await expect(
      answerInboxItem(c, { projectId: P1, ref: 'ask:notice', answer: 'Looks good' })
    ).resolves.toMatchObject({ outcome: 'answered', agentNotified: false });
    expect(askRow('notice').notified_at).toBeNull();
    const resolvedAt = Number(askRow('notice').resolved_at);
    await expect(runInboxAskSweep(env, resolvedAt + 120_000)).resolves.toMatchObject({
      noticesRetried: 1,
    });
    expect(askRow('notice').notified_at).not.toBeNull();
    expect(edges.acceptPromptDelivery).toHaveBeenLastCalledWith(
      env,
      P1,
      expect.objectContaining({
        deliveryId: 'inbox-ask:notice',
        sourceKind: 'inbox_ask',
        sourceTaskId: 'task-1',
        targetSessionId: 'chat-1',
        metadata: expect.objectContaining({ creatorUserId: 'owner', outcome: 'answered' }),
      })
    );
    // Retried once: a second sweep has nothing left to do.
    await expect(runInboxAskSweep(env, resolvedAt + 180_000)).resolves.toMatchObject({
      noticesRetried: 0,
    });
  });

  it('archiving an ask sends no notice, now or from the sweep', async () => {
    ask('quiet', { source_session_id: 'chat-1', source_task_id: 'task-1' });
    await expect(
      archiveInboxItem(ctx('owner'), { projectId: P1, ref: 'ask:quiet' })
    ).resolves.toMatchObject({ outcome: 'archived', agentNotified: false });
    expect(askRow('quiet').status).toBe('archived');
    expect(askRow('quiet').notified_at).not.toBeNull();
    const resolvedAt = Number(askRow('quiet').resolved_at);
    await expect(runInboxAskSweep(env, resolvedAt + 120_000)).resolves.toMatchObject({
      noticesRetried: 0,
    });
    expect(edges.acceptPromptDelivery).not.toHaveBeenCalled();
  });

  it('the sweep sends nothing for items an earlier build archived without a notice', async () => {
    const resolvedAt = Date.now() - 10 * 60_000;
    const closed = {
      source_session_id: 'chat-1',
      source_task_id: 'task-1',
      resolved_at: resolvedAt,
    };
    ask('old-question', { ...closed, kind: 'question', status: 'archived' });
    ask('old-review', { ...closed, kind: 'review', status: 'archived' });
    ask('old-result', { ...closed, kind: 'result', status: 'archived' });
    ask('old-task', { ...closed, kind: 'task', status: 'archived' });
    // Control: an answer whose notice was not queued is still retried in the same run.
    ask('old-answer', { ...closed, kind: 'review', status: 'answered' });
    await expect(runInboxAskSweep(env, Date.now())).resolves.toMatchObject({ noticesRetried: 1 });
    expect(edges.acceptPromptDelivery).toHaveBeenCalledTimes(1);
    expect(edges.acceptPromptDelivery).toHaveBeenLastCalledWith(
      env,
      P1,
      expect.objectContaining({ deliveryId: 'inbox-ask:old-answer' })
    );
    expect(askRow('old-question').notified_at).toBeNull();
    expect(askRow('old-review').notified_at).toBeNull();
    expect(askRow('old-result').notified_at).toBeNull();
    expect(askRow('old-task').notified_at).toBeNull();
  });

  it('the sweep expires an open ask past its deadline and leaves an unexpired one', async () => {
    ask('due', { expires_at: 5_000, source_session_id: 'chat-1', source_task_id: 'task-1' });
    ask('later', { expires_at: 50_000 });
    await expect(runInboxAskSweep(env, 10_000)).resolves.toMatchObject({ expired: 1 });
    expect(askRow('due')).toMatchObject({ status: 'expired' });
    expect(askRow('due').notified_at).not.toBeNull();
    expect(askRow('later').status).toBe('open');
  });
});

describe('createAsk', () => {
  const base = {
    projectId: P1,
    assigneeUserId: 'owner',
    kind: 'task' as const,
    title: 'Rotate the deploy key.',
    sourceSessionId: 'chat-1',
    sourceTaskId: 'task-1',
  };

  it('refuses an assignee who is not an active member and a source task from another project', async () => {
    await expect(
      createAsk(ctx('owner'), { ...base, assigneeUserId: 'outsider' })
    ).rejects.toMatchObject({
      code: 'invalid_input',
    });
    insert('tasks', {
      id: 'task-2',
      project_id: P2,
      user_id: 'outsider',
      title: 'x',
      status: 'queued',
    });
    await expect(
      createAsk(ctx('owner'), { ...base, sourceTaskId: 'task-2' })
    ).rejects.toMatchObject({
      code: 'invalid_input',
    });
    await expect(createAsk(ctx('owner'), base)).resolves.toMatchObject({ created: true });
  });

  it('returns the existing row for a repeated dedupe key', async () => {
    const first = await createAsk(ctx('owner'), { ...base, dedupeKey: 'k' });
    const second = await createAsk(ctx('owner'), { ...base, dedupeKey: 'k', title: 'Other' });
    expect(second).toEqual({ ref: first.ref, id: first.id, created: false });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM asks').get()).toEqual({ n: 1 });
  });

  it('caps open items per chat with the admin setting', async () => {
    insert('platform_settings', {
      key: 'inbox.openItemsPerChat',
      value: '2',
      updated_at: '2026-11-16T00:00:00Z',
    });
    await createAsk(ctx('owner'), base);
    await createAsk(ctx('owner'), base);
    await expect(createAsk(ctx('owner'), base)).rejects.toMatchObject({ code: 'rate_limited' });
    // Another chat is not capped by this one.
    insert('tasks', {
      id: 'task-3',
      project_id: P1,
      user_id: 'owner',
      title: 'y',
      status: 'queued',
    });
    await expect(
      createAsk(ctx('owner'), { ...base, sourceSessionId: 'chat-2', sourceTaskId: 'task-3' })
    ).resolves.toMatchObject({ created: true });
  });
});

describe('inbox answers and archives for every store', () => {
  it('fulfils a secret from the app, and refuses a value from any other surface', async () => {
    secretRequest('sec');
    await expect(
      answerInboxItem(ctx('owner', 'connector'), {
        projectId: P1,
        ref: 'secret:sec',
        secret: { value: 'sk_test_value' },
      })
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(
      sqlite.prepare("SELECT status FROM runtime_secret_requests WHERE id='sec'").get()
    ).toEqual({
      status: 'pending',
    });
    await expect(
      answerInboxItem(ctx('owner'), {
        projectId: P1,
        ref: 'secret:sec',
        secret: { value: 'sk_test_value' },
      })
    ).resolves.toMatchObject({ outcome: 'fulfilled', agentNotified: true });
    expect(
      sqlite.prepare("SELECT status FROM runtime_secret_requests WHERE id='sec'").get()
    ).toEqual({
      status: 'fulfilled',
    });
    const stored = sqlite
      .prepare(
        "SELECT stored_value, is_secret FROM project_runtime_env_vars WHERE env_key='KEY_SEC'"
      )
      .get() as { stored_value: string; is_secret: number };
    expect(stored.is_secret).toBe(1);
    expect(stored.stored_value).not.toContain('sk_test_value');
  });

  it('archiving a secret request declines it', async () => {
    secretRequest('sec');
    await expect(
      archiveInboxItem(ctx('owner'), { projectId: P1, ref: 'secret:sec' })
    ).resolves.toMatchObject({ outcome: 'declined' });
    expect(
      sqlite.prepare("SELECT status FROM runtime_secret_requests WHERE id='sec'").get()
    ).toEqual({
      status: 'declined',
    });
  });

  it('shows a secret request to the requester, or to secret writers when the requester cannot supply it', async () => {
    secretRequest('mine', 'owner');
    secretRequest('maintainers', 'colleague');
    // The owner can supply secrets: only their own request is theirs; the maintainer cannot, so
    // their request also reaches the members who can.
    expect(refs(await listInbox(ctx('owner'), {})).sort()).toEqual([
      'secret:maintainers',
      'secret:mine',
    ]);
    expect(refs(await listInbox(ctx('admin'), {}))).toEqual(['secret:maintainers']);
    // The colleague sees their own request but cannot act on it (no secret:write).
    const colleague = await listInbox(ctx('colleague'), { filter: 'blocking' });
    expect(colleague.items).toMatchObject([{ ref: 'secret:maintainers', canAct: false }]);
    // A writer is not shown another writer's request, and cannot reach it by ref.
    await expect(
      getInboxItem(ctx('admin'), { projectId: P1, ref: 'secret:mine' })
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      archiveInboxItem(ctx('admin'), { projectId: P1, ref: 'secret:mine' })
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(
      sqlite.prepare("SELECT status FROM runtime_secret_requests WHERE id='mine'").get()
    ).toEqual({
      status: 'pending',
    });
  });

  it('decides an approval only from the app, and archive denies it', async () => {
    approval('appr');
    await expect(
      answerInboxItem(ctx('admin', 'connector'), {
        projectId: P1,
        ref: 'approval:appr',
        decision: 'approve',
      })
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      archiveInboxItem(ctx('admin', 'connector'), { projectId: P1, ref: 'approval:appr' })
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(
      sqlite.prepare("SELECT status FROM operations_action_approvals WHERE id='appr'").get()
    ).toEqual({ status: 'pending' });
    await expect(
      archiveInboxItem(ctx('admin'), { projectId: P1, ref: 'approval:appr' })
    ).resolves.toMatchObject({ outcome: 'denied' });
    expect(
      sqlite
        .prepare("SELECT status, decided_by FROM operations_action_approvals WHERE id='appr'")
        .get()
    ).toEqual({ status: 'denied', decided_by: 'admin' });
  });

  it('archiving a permission answers nothing: the item leaves the inbox and the agent is not told', async () => {
    const c = ctx('owner');
    c.ports.inbox.attentionMarker = vi.fn().mockResolvedValue({
      id: 'm-perm',
      sessionId: 'chat-1',
      taskId: 'task-1',
      source: 'acp_interaction',
      reason: 'acp_interaction_pending',
      options: [],
      category: null,
      interactionId: 'interaction-1',
      interactionKind: 'permission',
      createdAt: 10,
      expiresAt: null,
      resolvedAt: null,
      inboxArchivedAt: null,
      topic: 'Chat',
      canRead: true,
      canWrite: true,
    });
    c.ports.inbox.archiveInteraction = vi.fn().mockResolvedValue(undefined);
    c.ports.connector.prepareAgentAnswer = vi.fn();
    c.ports.chat.answerAgentInteraction = vi.fn();
    await expect(
      archiveInboxItem(c, { projectId: P1, ref: 'attention:chat-1:m-perm' })
    ).resolves.toEqual({
      ref: 'attention:chat-1:m-perm',
      outcome: 'archived',
      agentNotified: false,
    });
    expect(c.ports.inbox.archiveInteraction).toHaveBeenCalledWith('owner', P1, 'chat-1', 'm-perm');
    expect(c.ports.connector.prepareAgentAnswer).not.toHaveBeenCalled();
    expect(c.ports.chat.answerAgentInteraction).not.toHaveBeenCalled();
  });

  it('a question a member can only read is not theirs to see or answer', async () => {
    const c = ctx('colleague');
    c.ports.inbox.attentionMarker = vi.fn().mockResolvedValue({
      id: 'm-q',
      sessionId: 'chat-1',
      taskId: 'task-1',
      source: 'request_human_input',
      reason: 'Owner-only question',
      options: [],
      category: null,
      interactionId: null,
      interactionKind: null,
      createdAt: 10,
      expiresAt: null,
      resolvedAt: null,
      inboxArchivedAt: null,
      topic: 'Chat',
      canRead: true,
      canWrite: false,
    });
    await expect(
      getInboxItem(c, { projectId: P1, ref: 'attention:chat-1:m-q' })
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('archiving an ask filed from a chat needs no agent-wake grant, because it wakes nothing', async () => {
    ask('from-chat', { source_session_id: 'chat-1', source_task_id: 'task-1' });
    const c = ctx('owner');
    c.ports.inbox.authorizeAnswerWake = vi
      .fn()
      .mockRejectedValue(new OperationError('forbidden', 'Not a writer of this chat'));
    await expect(
      archiveInboxItem(c, { projectId: P1, ref: 'ask:from-chat' })
    ).resolves.toMatchObject({ outcome: 'archived', agentNotified: false });
    expect(c.ports.inbox.authorizeAnswerWake).not.toHaveBeenCalled();
    expect(askRow('from-chat').status).toBe('archived');
    expect(edges.acceptPromptDelivery).not.toHaveBeenCalled();
    // Control: the same grant still gates an answer, which does wake the agent.
    ask('answer-gated', { source_session_id: 'chat-1', source_task_id: 'task-1' });
    await expect(
      answerInboxItem(c, { projectId: P1, ref: 'ask:answer-gated', answer: 'Looks good' })
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(askRow('answer-gated').status).toBe('open');
  });

  it('the closing write is bound to the project it read (a row moved in between is not closed)', async () => {
    ask('moving');
    const original = env.DATABASE.prepare.bind(env.DATABASE);
    let moved = false;
    vi.spyOn(env.DATABASE, 'prepare').mockImplementation((query: string) => {
      if (!moved && query.trimStart().startsWith('UPDATE asks')) {
        moved = true;
        sqlite.prepare("UPDATE asks SET project_id = 'proj-2' WHERE id = 'moving'").run();
      }
      return original(query);
    });
    await expect(
      archiveInboxItem(ctx('owner'), { projectId: P1, ref: 'ask:moving' })
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(askRow('moving')).toMatchObject({ status: 'open', project_id: 'proj-2' });
  });
});

describe('inbox list query plan', () => {
  it('reads open questions through the partial index, not the whole chat history', () => {
    sqlite.exec(
      'CREATE INDEX idx_session_summaries_project_creator ON session_summaries (project_id, created_by_user_id, updated_at)'
    );
    const insertChat = sqlite.prepare(
      'INSERT INTO session_summaries (id, project_id, created_by_user_id, status, started_at, updated_at, attention_json) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
    for (let index = 0; index < 2_000; index += 1)
      insertChat.run(`h${index}`, P1, 'owner', 'stopped', index, index, null);
    sqlite.exec('ANALYZE');
    const c = ctx('owner');
    const { sql, params } = inboxItemsSql(c, {
      filter: 'needs_you',
      now: Date.now(),
      forCount: true,
    });
    const plan = sqlite
      .prepare(`EXPLAIN QUERY PLAN WITH items AS (${sql}) SELECT COUNT(*) FROM items`)
      .all(...params) as { detail: string }[];
    const summaryStep = plan.find(
      (step) => step.detail.includes('session_summaries') || step.detail.includes(' ss ')
    );
    expect(plan.map((step) => step.detail).join('\n')).toContain(
      'idx_session_summaries_open_attention'
    );
    expect(summaryStep).toBeDefined();
  });
});
