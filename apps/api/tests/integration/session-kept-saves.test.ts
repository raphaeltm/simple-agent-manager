/**
 * Saves kept after a wake could not restore them, end to end: the real wake
 * (`startSamAwareAgentSession`), the real completion of the next sleep (`completeSessionSnapshot`),
 * the real purge, and the real `recover_saved_files` call over `/mcp` with the token the wake gave
 * the agent. SQLite runs the shipped migration, R2 holds bytes, and Git and the unpack script run
 * for real. Only ProjectData and the VM agent's HTTP endpoints are substituted.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../src/db/schema';
import type { Env } from '../../src/env';
import { mcpRoutes } from '../../src/routes/mcp';
import { runSessionSnapshotPurge } from '../../src/scheduled/session-snapshot-purge';
import { startSamAwareAgentSession } from '../../src/services/agent-session-bootstrap';
import { instantFailedRestoreStart } from '../../src/services/instant-transcript-fallback';
import { storeMcpToken } from '../../src/services/mcp-token';
import { buildSessionSnapshotR2Key } from '../../src/services/session-snapshot-artifacts';
import {
  completeSessionSnapshot,
  deleteSessionSnapshotState,
} from '../../src/services/session-snapshots';
import {
  type CapturedSave,
  captureSave,
  createCheckout,
  createOrigin,
  git,
  MemoryKV,
  MemoryR2,
  receiveUpload,
  runShell,
  sha256,
} from '../helpers/session-kept-save-fixture';
import { applySqliteMigration, createAllSchemaTables, createSqliteD1 } from '../helpers/sqlite-d1';
import { createRouteTestApp } from '../unit/routes/route-test-app';

const mocks = vi.hoisted(() => ({
  restore: vi.fn(),
  start: vi.fn(),
  fetchNodeAgent: vi.fn(),
  persistMessage: vi.fn(),
}));

vi.mock('../../src/services/node-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/node-agent')>()),
  createAgentSessionOnNode: vi.fn(async () => undefined),
  restoreAgentSessionOnNode: (...args: unknown[]) => mocks.restore(...args),
  startAgentSessionOnNode: (...args: unknown[]) => mocks.start(...args),
  fetchNodeAgent: (...args: unknown[]) => mocks.fetchNodeAgent(...args),
}));
vi.mock('../../src/services/jwt', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/jwt')>()),
  signWorkspaceConnectionToken: vi.fn(async () => ({ token: 'connection-token' })),
}));
vi.mock('../../src/services/project-data', () => ({
  createAcpSession: vi.fn(async () => ({ id: 'acp-1' })),
  getAcpSession: vi.fn(async () => null),
  persistMessage: (...args: unknown[]) => mocks.persistMessage(...args),
  transitionAcpSession: vi.fn(async () => undefined),
  prepareAcpSessionForFreshStart: vi.fn(async () => ({ id: 'acp-1' })),
}));
vi.mock('../../src/services/session-expiry', () => ({
  expireDegradedSleepingConversations: vi.fn(async () => undefined),
  expireSleepingConversation: vi.fn(async () => true),
}));

const DAY_MS = 24 * 60 * 60 * 1000;
const START = new Date('2026-12-25T10:00:00.000Z');
const HOME_FILES = { 'claude/projects/session.jsonl': Buffer.from('{"line":1}\n') };
/** Bytes that would not survive being read or written as text. */
const BINARY = Buffer.from([0, 255, 13, 10, 0, 128, 200, 10]);

describe('saves kept after a failed restore', () => {
  let root: string;
  let origin: string;
  let sqlite: Database.Database;
  let env: Env;
  let r2: MemoryR2;
  let checkouts: Map<string, string>;
  let wakes: number;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: START });
    vi.clearAllMocks();
    root = mkdtempSync(join(tmpdir(), 'sam-kept-save-'));
    origin = createOrigin(root);
    sqlite = new Database(':memory:');
    createAllSchemaTables(sqlite, schema);
    sqlite.exec('DROP TABLE session_snapshot_kept_saves');
    applySqliteMigration(
      sqlite,
      new URL('../../src/db/migrations/0281_session_snapshot_kept_saves.sql', import.meta.url)
    );
    for (const user of ['user-1', 'user-2']) {
      sqlite.prepare(`INSERT INTO users (id, status) VALUES (?, 'active')`).run(user);
    }
    for (const project of ['project-1', 'project-2']) {
      sqlite.prepare(`INSERT INTO projects (id, user_id) VALUES (?, 'user-1')`).run(project);
      for (const user of ['user-1', 'user-2']) {
        sqlite
          .prepare(
            `INSERT INTO project_members (project_id, user_id, role, status) VALUES (?, ?, 'member', 'active')`
          )
          .run(project, user);
      }
    }
    sqlite
      .prepare(
        `INSERT INTO nodes (id, user_id, status, runtime) VALUES ('node-1', 'user-1', 'running', 'vm')`
      )
      .run();
    r2 = new MemoryR2();
    env = {
      DATABASE: createSqliteD1(sqlite),
      R2: r2,
      KV: new MemoryKV(),
      BASE_DOMAIN: 'example.com',
      ENCRYPTION_KEY: Buffer.alloc(32, 5).toString('base64'),
    } as unknown as Env;
    checkouts = new Map();
    wakes = 0;
    mocks.fetchNodeAgent.mockImplementation(
      async (_node: string, _env: Env, url: string, init: RequestInit) => {
        const workspaceId = /workspaces\/([^/]+)\/files\/upload$/.exec(url)?.[1] ?? '';
        return receiveUpload(checkouts.get(workspaceId)!, init);
      }
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    sqlite.close();
    rmSync(root, { recursive: true, force: true });
  });

  const db = () => drizzle(env.DATABASE, { schema });
  const keptRows = () =>
    sqlite.prepare('SELECT * FROM session_snapshot_kept_saves ORDER BY created_at').all() as Array<
      Record<string, unknown>
    >;
  const savedKeys = (generation: string) =>
    [...r2.objects.keys()].filter((key) => key.includes(`/${generation}/`)).sort();
  const notices = () => mocks.persistMessage.mock.calls.map((call) => String(call[4]));

  /** A sleep saves the checkout and completes, exactly as `/session-snapshot/complete` does. */
  async function sleep(
    generation: string,
    save: CapturedSave,
    chat = 'chat-1',
    projectId = 'project-1'
  ) {
    sqlite
      .prepare(
        `INSERT INTO session_snapshots (id, chat_session_id, project_id, user_id, workspace_id, status, expires_at)
         SELECT ?, ?, ?, 'user-1', 'ws-0', 'pending', '2027-12-01T00:00:00.000Z'
         WHERE NOT EXISTS (SELECT 1 FROM session_snapshots WHERE chat_session_id = ?)`
      )
      .run(`snapshot-${chat}`, chat, projectId, chat);
    sqlite
      .prepare('UPDATE session_snapshots SET capture_generation = ? WHERE chat_session_id = ?')
      .run(generation, chat);
    for (const artifact of ['home', 'wip'] as const) {
      const body = save[artifact];
      if (body) await r2.put(buildSessionSnapshotR2Key(env, chat, generation, artifact), body);
    }
    await completeSessionSnapshot(db(), env, {
      chatSessionId: chat,
      captureGeneration: generation,
      agentSessionId: 'agent-1',
      runtime: 'vm',
      status: 'available',
      degradation: 'none',
      baseCommit: save.baseCommit,
      manifest: { version: 1, git: { branch: 'sam/feature' } },
      artifactSizes: {
        homeBytes: save.home?.length ?? null,
        wipBytes: save.wip?.length ?? null,
      },
      artifactSha256: {
        homeSha256: save.home ? sha256(save.home) : null,
        wipSha256: save.wip ? sha256(save.wip) : null,
      },
    } as unknown as Parameters<typeof completeSessionSnapshot>[2]);
  }

  interface WakeOwner {
    chat?: string;
    projectId?: string;
    userId?: string;
  }

  /** A wake on a new workspace. `restoreAnswer` is what its VM agent answers. */
  async function wake(restoreAnswer: Record<string, unknown>, owner: WakeOwner = {}) {
    const { chat = 'chat-1', projectId = 'project-1', userId = 'user-1' } = owner;
    const workspaceId = `ws-${++wakes}`;
    const checkout = createCheckout(root, origin, workspaceId);
    checkouts.set(workspaceId, checkout);
    sqlite
      .prepare(
        `INSERT INTO workspaces (id, node_id, project_id, user_id, chat_session_id, status)
         VALUES (?, 'node-1', ?, ?, ?, 'running')`
      )
      .run(workspaceId, projectId, userId, chat);
    mocks.restore.mockResolvedValueOnce(restoreAnswer);
    mocks.start.mockClear();
    let token = '';
    const result = await startSamAwareAgentSession(db(), env, {
      nodeId: 'node-1',
      workspaceId,
      projectId,
      userId,
      chatSessionId: chat,
      restoreSnapshotChatSessionId: chat,
      label: 'Session',
      agentType: 'claude-code',
      visibleInitialPrompt: 'continue',
      promptKind: 'conversation',
      actor: { type: 'system', id: null, reasonPrefix: 'test' },
      onMcpToken: async (value) => {
        token = value;
      },
    });
    const instructions = JSON.stringify(mocks.start.mock.calls[0] ?? []);
    return { workspaceId, checkout, token, result, instructions };
  }

  async function recover(token: string, args: Record<string, unknown> = {}) {
    const response = await createRouteTestApp('/mcp', mcpRoutes).request(
      '/mcp',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'recover_saved_files', arguments: args },
        }),
      },
      env,
      { waitUntil: () => undefined, passThroughOnException: () => undefined } as never
    );
    const text = await response.text();
    // No answer may expose where a save is stored.
    expect(text).not.toContain('session-snapshots');
    expect(text).not.toMatch(/https?:\/\//);
    const body = JSON.parse(text) as {
      result?: { content: Array<{ text: string }> };
      error?: { message: string };
    };
    return {
      error: body.error?.message,
      value: body.result ? JSON.parse(body.result.content[0]!.text) : undefined,
    };
  }

  /** Real work: an unpushed commit, a staged edit, an unstaged edit, new and deleted files. */
  function doWork(checkout: string) {
    git(checkout, ['checkout', '--quiet', '-b', 'sam/feature']);
    writeFileSync(join(checkout, 'committed.bin'), BINARY);
    git(checkout, ['add', '-A']);
    git(checkout, ['commit', '--quiet', '-m', 'unpushed work']);
    writeFileSync(join(checkout, 'notes.txt'), 'staged notes\n');
    git(checkout, ['add', 'notes.txt']);
    writeFileSync(join(checkout, 'notes.txt'), 'staged notes\nand an unstaged line\n');
    writeFileSync(join(checkout, 'untracked.bin'), Buffer.concat([BINARY, BINARY]));
    rmSync(join(checkout, 'README.md'));
    return git(checkout, ['rev-parse', 'HEAD']);
  }

  /** Sleep with real work saved, and return what the first workspace held. */
  async function sleepWithWork(generation = 'gen-1', chat = 'chat-1') {
    const before = createCheckout(root, origin, `before-${generation}-${chat}`);
    const commit = doWork(before);
    await sleep(generation, captureSave(root, before, HOME_FILES), chat);
    return { before, commit };
  }

  const failed = (home: boolean, repository: boolean) => ({
    status: 'degraded',
    restoredParts: { home, repository },
  });

  it('keeps the save through later sleeps and recovers the work byte for byte', async () => {
    const { before, commit } = await sleepWithWork();
    const first = await wake(failed(true, false));
    // The fresh agent goes on and commits newer work, then the chat sleeps again.
    writeFileSync(join(first.checkout, 'notes.txt'), 'newer work\n');
    await sleep('gen-2', captureSave(root, first.checkout, HOME_FILES));
    expect(savedKeys('gen-1')).toHaveLength(3);

    // This time everything comes back, so the agent works in the newer checkout.
    const second = await wake({ status: 'restored' });
    writeFileSync(join(second.checkout, 'notes.txt'), 'newer work\n');
    const statusBefore = git(second.checkout, ['status', '--porcelain']);
    const headBefore = git(second.checkout, ['rev-parse', 'HEAD']);

    const listed = await recover(second.token);
    expect(listed.value.saves).toEqual([
      expect.objectContaining({ savedCommit: commit, savedBranch: 'sam/feature' }),
    ]);
    const sent = await recover(second.token, { saveId: listed.value.saves[0].saveId });
    expect(sent.value).toMatchObject({ complete: true, savedCommit: commit });
    runShell(second.checkout, sent.value.run);

    const output = join(
      second.checkout,
      '..',
      '.private',
      `sam-recovered-${listed.value.saves[0].saveId}`
    );
    const recovered = join(output, 'repository');
    expect(git(recovered, ['rev-parse', 'HEAD'])).toBe(commit);
    for (const file of ['committed.bin', 'notes.txt', 'untracked.bin']) {
      expect(readFileSync(join(recovered, file)).equals(readFileSync(join(before, file)))).toBe(
        true
      );
    }
    // Staged, unstaged, new and deleted files keep their exact state.
    expect(git(recovered, ['status', '--porcelain'])).toBe(git(before, ['status', '--porcelain']));
    expect(git(recovered, ['show', ':notes.txt'])).toBe('staged notes');
    expect(
      readFileSync(join(output, 'home/claude/projects/session.jsonl')).equals(
        HOME_FILES['claude/projects/session.jsonl']
      )
    ).toBe(true);

    // The newer work was not touched, and no parts are left behind.
    expect(git(second.checkout, ['status', '--porcelain'])).toBe(statusBefore);
    expect(git(second.checkout, ['rev-parse', 'HEAD'])).toBe(headBefore);
    expect(readFileSync(join(second.checkout, 'notes.txt'), 'utf8')).toBe('newer work\n');
    expect(runShell(join(output, '..'), 'ls')).toMatch(
      /^sam-kept-\w+-unpack\.sh\nsam-recovered-\w+\n$/
    );
  });

  it('recovers from a subfolder and from a linked worktree of the checkout', async () => {
    const { commit } = await sleepWithWork();
    const woken = await wake(failed(false, false));
    const saveId = String(keptRows()[0]!.id);
    git(woken.checkout, ['worktree', 'add', '--quiet', '-b', 'side', join(root, 'side')]);
    const sent = await recover(woken.token, { saveId });
    runShell(join(root, 'side'), sent.value.run);
    const recovered = join(woken.checkout, '../.private', `sam-recovered-${saveId}`, 'repository');
    expect(git(recovered, ['rev-parse', 'HEAD'])).toBe(commit);
  });

  it('a successful restore still replaces and deletes the old save', async () => {
    await sleepWithWork();
    const woken = await wake({ status: 'restored' });
    await sleep('gen-2', captureSave(root, woken.checkout, HOME_FILES));
    expect(savedKeys('gen-1')).toEqual([]);
    expect(savedKeys('gen-2')).toHaveLength(3);
    expect(keptRows()).toEqual([]);
    expect(mocks.persistMessage).not.toHaveBeenCalled();
    expect((await recover(woken.token)).value).toEqual({ saves: [] });
  });

  it('says what is missing, until when it is kept and how to get it back', async () => {
    await sleepWithWork();
    const woken = await wake(failed(true, false));
    expect(notices()).toEqual([
      expect.stringMatching(
        /^SAM could not restore the repository changes saved at the last sleep\. Unpushed commits and uncommitted changes are missing\. The home folder was restored\.\n\nThat save is kept until 1 January 2027 at 10:00 UTC\. To get the files back, ask the agent here to recover the saved files\./
      ),
    ]);
    expect(notices()[0]).not.toMatch(/session-snapshots|https?:/);
    expect(woken.instructions).toContain('recover_saved_files');
    expect(woken.instructions).toContain(String(keptRows()[0]!.id));
    expect(woken.instructions).not.toContain('session-snapshots/');
  });

  it.each([
    [
      'home only',
      failed(false, true),
      /all of the home folder .* The repository changes were restored/,
    ],
    ['both', failed(false, false), /are missing, and so is some or all of the home folder/],
    ['an older VM agent that does not say', { status: 'degraded' }, /could not confirm that all/],
  ])('claims only what is true when the failed part is %s', async (_name, answer, text) => {
    await sleepWithWork();
    await wake(answer);
    expect(keptRows()).toHaveLength(1);
    expect(notices()[0]).toMatch(text);
  });

  it('keeps nothing when every file came back and only the agent could not resume', async () => {
    await sleepWithWork();
    const woken = await wake(failed(true, true));
    expect(keptRows()).toEqual([]);
    expect(notices()[0]).toMatch(/^SAM restored the files saved at the last sleep, but could not/);
    expect(woken.instructions).not.toContain('are missing from this workspace');
  });

  it('says so when the last sleep saved no files', async () => {
    await sleep('gen-1', { baseCommit: 'a'.repeat(40), home: null, wip: null });
    await wake(failed(false, false));
    expect(keptRows()).toEqual([]);
    expect(notices()[0]).toMatch(/^The last sleep saved no files for this conversation/);
  });

  it('does not start the agent when a save that should be kept cannot be recorded', async () => {
    await sleepWithWork();
    sqlite.exec('DROP TABLE session_snapshot_kept_saves');
    await expect(wake(failed(false, false))).rejects.toThrow();
    expect(mocks.start).not.toHaveBeenCalled();
    expect(savedKeys('gen-1')).toHaveLength(3);
  });

  it('Instant: keeps the save, tells the chat and the agent, and recovers the work', async () => {
    const { before, commit } = await sleepWithWork();
    const checkout = createCheckout(root, origin, 'ws-instant');
    checkouts.set('ws-instant', checkout);
    sqlite
      .prepare(
        `INSERT INTO workspaces (id, node_id, project_id, user_id, chat_session_id, status)
         VALUES ('ws-instant', 'node-1', 'project-1', 'user-1', 'chat-1', 'running')`
      )
      .run();
    const owner = { projectId: 'project-1', userId: 'user-1', chatSessionId: 'chat-1' };
    const body = await instantFailedRestoreStart(
      env,
      {
        ...owner,
        workspaceId: 'ws-instant',
        nodeId: 'node-1',
        agentSessionId: 'agent-1',
        startedAt: 1,
        contract: { version: 1, agentType: 'claude-code', taskContext: null } as never,
        mcpServers: [],
      },
      failed(true, false)
    );
    const saveId = String(keptRows()[0]!.id);
    expect(body).toMatchObject({
      agentType: 'claude-code',
      deliveryId: 'failed-restore-agent-1-1',
      injectedInstructions: expect.stringContaining(saveId),
    });
    expect(notices()).toEqual([
      expect.stringMatching(/That save is kept until 1 January 2027 at 10:00 UTC/),
    ]);

    await sleep('gen-2', captureSave(root, checkout, HOME_FILES));
    await storeMcpToken(
      env.KV,
      'instant-token',
      {
        ...owner,
        taskId: '',
        contextType: 'conversation',
        workspaceId: 'ws-instant',
        createdAt: new Date().toISOString(),
      },
      env
    );
    runShell(checkout, (await recover('instant-token', { saveId })).value.run);
    const recovered = join(checkout, '../.private', `sam-recovered-${saveId}`, 'repository');
    expect(git(recovered, ['rev-parse', 'HEAD'])).toBe(commit);
    expect(git(recovered, ['diff'])).toBe(git(before, ['diff']));
  });

  it('keeps one record and one notice when the same wake is retried', async () => {
    await sleepWithWork();
    await wake(failed(true, false));
    vi.setSystemTime(START.getTime() + 60_000);
    await wake(failed(true, false));
    expect(keptRows()).toHaveLength(1);
    expect(new Set(notices()).size).toBe(1);
  });

  it('repeated failures never push out the save that holds the real work', async () => {
    const { commit } = await sleepWithWork();
    let token = '';
    for (let round = 2; round <= 13; round++) {
      vi.setSystemTime(Date.now() + 60_000);
      const woken = await wake(failed(false, false));
      token = woken.token;
      await sleep(`gen-${round}`, captureSave(root, woken.checkout, HOME_FILES));
    }
    expect(keptRows()).toHaveLength(10);
    expect(savedKeys('gen-1')).toHaveLength(3);
    // The 11th and 12th failed saves were refused, so they were replaced as usual.
    expect(savedKeys('gen-11')).toEqual([]);
    expect(savedKeys('gen-12')).toEqual([]);
    expect(notices().at(-1)).toMatch(/already keeps 10 earlier saves, which is the limit/);
    const { saves } = (await recover(token)).value;
    expect(saves[0]).toMatchObject({ savedCommit: commit });
  });

  it('deletes an expired save and its objects, and no longer offers it', async () => {
    await sleepWithWork();
    const woken = await wake(failed(false, false));
    const saveId = String(keptRows()[0]!.id);
    await sleep('gen-2', captureSave(root, woken.checkout, HOME_FILES));

    await runSessionSnapshotPurge(env, new Date(START.getTime() + 7 * DAY_MS - 1000));
    expect(savedKeys('gen-1')).toHaveLength(3);

    const expired = new Date(START.getTime() + 7 * DAY_MS + 1000);
    vi.setSystemTime(expired);
    const later = await wake({ status: 'restored' });
    expect((await recover(later.token)).value).toEqual({ saves: [] });
    expect((await recover(later.token, { saveId })).error).toMatch(/It may have expired/);
    r2.failDeletes = true;
    await runSessionSnapshotPurge(env, expired);
    expect(keptRows()).toHaveLength(1);
    r2.failDeletes = false;
    const stats = await runSessionSnapshotPurge(env, expired);
    expect(stats).toMatchObject({ deletedKeptSaves: 1, deletedObjects: 3, errors: 0 });
    expect(keptRows()).toEqual([]);
    expect(savedKeys('gen-1')).toEqual([]);
    expect(savedKeys('gen-2')).toHaveLength(3);
  });

  it('leaves the objects to the snapshot when the expired save is still the current one', async () => {
    await sleepWithWork();
    await wake(failed(false, false));
    sqlite.prepare(`UPDATE session_snapshots SET expires_at = '2027-06-01T00:00:00.000Z'`).run();
    await runSessionSnapshotPurge(env, new Date(START.getTime() + 8 * DAY_MS));
    expect(keptRows()).toEqual([]);
    expect(savedKeys('gen-1')).toHaveLength(3);
  });

  it('the seven-day snapshot purge leaves a kept save alone until its own time ends', async () => {
    await sleepWithWork();
    await wake(failed(false, false));
    sqlite
      .prepare(
        `UPDATE session_snapshots SET sleep_status = 'sleeping', sleeping_at = ?, expires_at = ?`
      )
      .run(START.toISOString(), START.toISOString());
    await runSessionSnapshotPurge(env, new Date(START.getTime() + DAY_MS));
    expect(sqlite.prepare('SELECT COUNT(*) n FROM session_snapshots').get()).toEqual({ n: 0 });
    expect(savedKeys('gen-1')).toHaveLength(3);
    await runSessionSnapshotPurge(env, new Date(START.getTime() + 8 * DAY_MS));
    expect(r2.objects.size).toBe(0);
    expect(keptRows()).toEqual([]);
  });

  it('deletes every kept save with the chat, and only that chat', async () => {
    await sleepWithWork();
    const woken = await wake(failed(false, false));
    await sleep('gen-2', captureSave(root, woken.checkout, HOME_FILES));
    await sleepWithWork('gen-9', 'chat-2');
    await wake(failed(false, false), { chat: 'chat-2' });
    expect(await deleteSessionSnapshotState(db(), env, 'chat-1')).toBe(true);
    expect(keptRows().map((row) => row.chat_session_id)).toEqual(['chat-2']);
    expect([...r2.objects.keys()].every((key) => key.includes('/gen-9/'))).toBe(true);
    expect(savedKeys('gen-9')).toHaveLength(3);
  });

  it.each(['projects', 'users'])('leaves no objects when its row in %s is gone', async (table) => {
    await sleepWithWork();
    const woken = await wake(failed(false, false));
    await sleep('gen-2', captureSave(root, woken.checkout, HOME_FILES));
    sqlite.pragma('foreign_keys = ON');
    sqlite
      .prepare(`DELETE FROM ${table} WHERE id = ?`)
      .run(table === 'projects' ? 'project-1' : 'user-1');
    await runSessionSnapshotPurge(env, new Date(START.getTime() + 1000));
    expect(keptRows()).toEqual([]);
    expect(savedKeys('gen-1')).toEqual([]);
  });

  it('refuses another chat, project or user, with the same answer as a missing save', async () => {
    await sleepWithWork();
    const owner = await wake(failed(false, false));
    const saveId = String(keptRows()[0]!.id);
    const missing = (await recover(owner.token, { saveId: '01MISSING' })).error;
    expect(missing).toMatch(/This chat has no kept save with that saveId/);

    const strangers: WakeOwner[] = [
      { chat: 'chat-2' },
      { projectId: 'project-2' },
      { userId: 'user-2' },
    ];
    for (const stranger of strangers) {
      const other = await wake({ status: 'restored' }, stranger);
      expect((await recover(other.token)).value).toEqual({ saves: [] });
      expect((await recover(other.token, { saveId })).error).toBe(missing);
      expect(existsSync(join(other.checkout, '..', '.private'))).toBe(false);
    }
    // The owner still can.
    expect((await recover(owner.token, { saveId })).value).toMatchObject({ complete: true });
  });

  it('sends a save larger than one part, and rejects a damaged copy without leaving files', async () => {
    const before = createCheckout(root, origin, 'before');
    doWork(before);
    const large = Buffer.alloc(34 * 1024 * 1024, 7);
    large.write('end', large.length - 3);
    await sleep('gen-1', captureSave(root, before, { 'big.bin': large }));
    const woken = await wake(failed(false, false));
    const saveId = String(keptRows()[0]!.id);
    const sent = await recover(woken.token, { saveId });
    expect(sent.value.complete).toBe(true);
    const folder = join(woken.checkout, '..', '.private');
    const part = join(folder, `sam-kept-${saveId}-home.tar.0001`);
    const original = readFileSync(part);
    writeFileSync(part, original.subarray(1));
    expect(() => runShell(woken.checkout, sent.value.run)).toThrow(/damaged/);
    expect(existsSync(join(folder, `sam-recovered-${saveId}`))).toBe(false);

    writeFileSync(part, original);
    runShell(woken.checkout, sent.value.run);
    const recovered = readFileSync(join(folder, `sam-recovered-${saveId}`, 'home/big.bin'));
    expect(recovered.equals(large)).toBe(true);
    expect(() => runShell(woken.checkout, sent.value.run)).toThrow(/already exists/);
  });

  it('continues from nextPart when one call runs out of time', async () => {
    const before = createCheckout(root, origin, 'before');
    doWork(before);
    await sleep('gen-1', captureSave(root, before, { 'big.bin': Buffer.alloc(40 * 1024 * 1024) }));
    const woken = await wake(failed(false, false));
    const saveId = String(keptRows()[0]!.id);
    const upload = mocks.fetchNodeAgent.getMockImplementation()!;
    mocks.fetchNodeAgent.mockImplementation(async (...args: unknown[]) => {
      vi.setSystemTime(Date.now() + 31_000);
      return upload(...args);
    });
    let args: Record<string, unknown> = { saveId };
    const seen: number[] = [];
    for (;;) {
      const answer = (await recover(woken.token, args)).value;
      if (answer.complete) {
        runShell(woken.checkout, answer.run);
        break;
      }
      seen.push(answer.nextPart);
      args = { saveId, part: answer.nextPart };
    }
    expect(seen).toEqual([1, 2, 3]);
  });
});
