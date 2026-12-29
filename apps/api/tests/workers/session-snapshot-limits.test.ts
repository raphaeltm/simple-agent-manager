/**
 * The sleep save size and retention settings, through the real writers on real D1 and R2:
 * `prepareSessionSnapshot` → `completeSessionSnapshot` → `markSessionSnapshotSleeping` →
 * `sessionSnapshotRestoreResponse`, which is what the VM agent's prepare, complete and restore
 * callbacks run.
 */
import { env } from 'cloudflare:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { beforeEach, describe, expect, it } from 'vitest';

import * as schema from '../../src/db/schema';
import type { Env } from '../../src/env';
import { invalidateAdminSettings, updateAdminSettings } from '../../src/services/admin-settings';
import { resolveSessionSnapshotCaptureBudgetBytes } from '../../src/services/session-snapshot-limits';
import { sessionSnapshotRestoreResponse } from '../../src/services/session-snapshot-restore-response';
import {
  completeSessionSnapshot,
  getRestorableSessionSnapshot,
  markSessionSnapshotSleeping,
  prepareSessionSnapshot,
  type SessionSnapshotManifest,
} from '../../src/services/session-snapshots';
import { seedUser } from './helpers/seed-d1';

const MB = 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const RUN = `snapshot-limits-${Date.now()}`;
const HOME = 'home';
const WIP = 'wip';

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function bindings(overrides: Record<string, string> = {}): Env {
  return {
    ...env,
    SESSION_SNAPSHOT_R2_PREFIX: `${RUN}/snapshots`,
    ...overrides,
  } as unknown as Env;
}

let seq = 0;
async function seedSleepingChat() {
  const id = `${RUN}-${++seq}`;
  const ids = {
    userId: `${id}-user`,
    nodeId: `${id}-node`,
    workspaceId: `${id}-workspace`,
    chatSessionId: `${id}-chat`,
    agentSessionId: `${id}-agent`,
  };
  await seedUser(ids.userId);
  await env.DATABASE.batch([
    env.DATABASE.prepare(
      `INSERT INTO nodes (id, user_id, name, status, vm_size, vm_location, runtime, created_at, updated_at)
       VALUES (?, ?, ?, 'running', 'small', 'local', 'vm', datetime('now'), datetime('now'))`
    ).bind(ids.nodeId, ids.userId, `${id}-node`),
    env.DATABASE.prepare(
      `INSERT INTO workspaces (id, node_id, user_id, name, repository, branch, status, vm_size, vm_location, chat_session_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'owner/repo', 'main', 'running', 'small', 'local', ?, datetime('now'), datetime('now'))`
    ).bind(ids.workspaceId, ids.nodeId, ids.userId, `${id}-workspace`, ids.chatSessionId),
    env.DATABASE.prepare(
      `INSERT INTO agent_sessions (id, workspace_id, user_id, status, created_at, updated_at)
       VALUES (?, ?, ?, 'running', datetime('now'), datetime('now'))`
    ).bind(ids.agentSessionId, ids.workspaceId, ids.userId),
  ]);
  return ids;
}

type Chat = Awaited<ReturnType<typeof seedSleepingChat>>;

/** One complete save of a 4-byte HOME archive and a 3-byte repository bundle. */
async function saveChat(testEnv: Env, chat: Chat) {
  const db = drizzle(env.DATABASE, { schema });
  const prepared = await prepareSessionSnapshot(db, testEnv, {
    workspaceId: chat.workspaceId,
    nodeId: chat.nodeId,
    projectId: null,
    userId: chat.userId,
    chatSessionId: chat.chatSessionId,
    agentSessionId: chat.agentSessionId,
    runtime: 'vm',
  });
  const [homeSha256, wipSha256] = await Promise.all([sha256Hex(HOME), sha256Hex(WIP)]);
  const baseCommit = 'f967ae394bed2c21f100f6cad23e3a2897caf65a';
  const manifest: SessionSnapshotManifest = {
    version: 1,
    chatSessionId: chat.chatSessionId,
    workspaceId: chat.workspaceId,
    agentSessionId: chat.agentSessionId,
    baseCommit,
    git: { branch: 'main', detached: false },
    status: 'available',
    degradation: 'none',
    skipped: [],
    artifacts: {
      home: { sizeBytes: HOME.length, sha256: homeSha256 },
      wip: { sizeBytes: WIP.length, sha256: wipSha256 },
    },
    createdAt: new Date().toISOString(),
  };
  await env.R2.put(prepared.keys.home, HOME, { sha256: homeSha256 });
  await env.R2.put(prepared.keys.wip, WIP, { sha256: wipSha256 });
  await completeSessionSnapshot(db, testEnv, {
    workspaceId: chat.workspaceId,
    chatSessionId: chat.chatSessionId,
    agentSessionId: chat.agentSessionId,
    runtime: 'vm',
    baseCommit,
    status: 'available',
    degradation: 'none',
    captureGeneration: prepared.generation,
    manifest,
    artifactSizes: { homeBytes: HOME.length, wipBytes: WIP.length },
    artifactSha256: { homeSha256, wipSha256 },
  });
  return { db, prepared };
}

async function storedExpiry(chatSessionId: string): Promise<number> {
  const row = await env.DATABASE.prepare(
    'SELECT expires_at FROM session_snapshots WHERE chat_session_id = ?'
  )
    .bind(chatSessionId)
    .first<{ expires_at: string }>();
  if (!row) throw new Error('snapshot row is missing');
  return Date.parse(row.expires_at);
}

/** Within a minute of `days` from now: the stamp is taken inside the call under test. */
function expectDaysFromNow(timestampMs: number, days: number): void {
  expect(Math.abs(timestampMs - (Date.now() + days * DAY_MS))).toBeLessThan(60_000);
}

async function saveSettings(
  testEnv: Env,
  actorUserId: string,
  changes: Array<{ name: string; value: number | null }>
): Promise<void> {
  await updateAdminSettings(testEnv, { actorUserId, changes: changes as never });
}

beforeEach(async () => {
  await env.DATABASE.prepare(
    "DELETE FROM platform_settings WHERE key LIKE 'sessionSnapshots.%'"
  ).run();
  invalidateAdminSettings(env as unknown as Env);
});

describe('sleep save size and retention settings', () => {
  it('sends the 1 GiB default and keeps a save 7 days when nothing is configured', async () => {
    const testEnv = bindings();
    const chat = await seedSleepingChat();
    const { prepared } = await saveChat(testEnv, chat);

    expect(prepared.config).toMatchObject({
      ttlDays: 7,
      totalBudgetBytes: 1024 * MB,
      entryThresholdBytes: 1024 * MB,
    });
    expectDaysFromNow(Date.parse(prepared.expiresAt), 7);
    expectDaysFromNow(await storedExpiry(chat.chatSessionId), 7);
  });

  it('applies settings an admin saves when the next save is prepared, completed and put to sleep', async () => {
    const testEnv = bindings();
    const chat = await seedSleepingChat();
    await saveSettings(testEnv, chat.userId, [
      { name: 'sessionSnapshots.saveMaxMb', value: 2048 },
      { name: 'sessionSnapshots.keepDays', value: 30 },
    ]);

    const { db, prepared } = await saveChat(testEnv, chat);
    expect(prepared.config).toMatchObject({
      ttlDays: 30,
      totalBudgetBytes: 2048 * MB,
      entryThresholdBytes: 2048 * MB,
    });
    // Stamped at prepare, and again when the save completes.
    expectDaysFromNow(Date.parse(prepared.expiresAt), 30);
    expectDaysFromNow(await storedExpiry(chat.chatSessionId), 30);

    // The sleep itself stamps the date the chat keeps while it is asleep.
    await saveSettings(testEnv, chat.userId, [{ name: 'sessionSnapshots.keepDays', value: 2 }]);
    expect(await markSessionSnapshotSleeping(db, testEnv, chat.chatSessionId)).toBe(true);
    expectDaysFromNow(await storedExpiry(chat.chatSessionId), 2);
  });

  it('prefers a saved setting to the older variable, and the variable to the default', async () => {
    const testEnv = bindings({
      SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES: String(300 * MB),
      SESSION_SNAPSHOT_TTL_DAYS: '3',
    });
    const first = await seedSleepingChat();
    const fromVariable = await saveChat(testEnv, first);
    expect(fromVariable.prepared.config).toMatchObject({
      ttlDays: 3,
      totalBudgetBytes: 300 * MB,
    });
    expectDaysFromNow(await storedExpiry(first.chatSessionId), 3);

    await saveSettings(testEnv, first.userId, [
      { name: 'sessionSnapshots.saveMaxMb', value: 512 },
      { name: 'sessionSnapshots.keepDays', value: 10 },
    ]);
    const second = await seedSleepingChat();
    const fromSetting = await saveChat(testEnv, second);
    expect(fromSetting.prepared.config).toMatchObject({
      ttlDays: 10,
      totalBudgetBytes: 512 * MB,
    });
    expectDaysFromNow(await storedExpiry(second.chatSessionId), 10);
  });
});

describe('a capture that is running when the save size changes', () => {
  async function captureRow(chatSessionId: string) {
    const row = await drizzle(env.DATABASE, { schema })
      .select()
      .from(schema.sessionSnapshots)
      .where(eq(schema.sessionSnapshots.chatSessionId, chatSessionId))
      .get();
    if (!row) throw new Error('snapshot row is missing');
    return row;
  }

  it('keeps the limit it was prepared with, and the next capture gets the new one', async () => {
    const testEnv = bindings();
    const chat = await seedSleepingChat();
    // First capture of the chat: `prepare` inserts the row.
    const { db, prepared } = await saveChat(testEnv, chat);
    expect(prepared.config.totalBudgetBytes).toBe(1024 * MB);

    await saveSettings(testEnv, chat.userId, [{ name: 'sessionSnapshots.saveMaxMb', value: 256 }]);

    const first = await captureRow(chat.chatSessionId);
    expect(first.captureBudgetBytes).toBe(1024 * MB);
    expect(await resolveSessionSnapshotCaptureBudgetBytes(testEnv, first)).toBe(1024 * MB);
    // Control: a capture with no recorded limit gets the setting as it is now.
    expect(
      await resolveSessionSnapshotCaptureBudgetBytes(testEnv, { captureBudgetBytes: null })
    ).toBe(256 * MB);

    // Next capture of the same chat: `prepare` updates the row of a complete save.
    const next = await prepareSessionSnapshot(db, testEnv, {
      workspaceId: chat.workspaceId,
      nodeId: chat.nodeId,
      projectId: null,
      userId: chat.userId,
      chatSessionId: chat.chatSessionId,
      agentSessionId: chat.agentSessionId,
      runtime: 'vm',
    });
    expect(next.config.totalBudgetBytes).toBe(256 * MB);
    const second = await captureRow(chat.chatSessionId);
    expect(second.captureGeneration).toBe(next.generation);
    expect(second.captureBudgetBytes).toBe(256 * MB);
  });
});

describe('a save made under a larger limit', () => {
  it('is still offered for restore at its own size after the limit is lowered', async () => {
    const chat = await seedSleepingChat();
    const { db } = await saveChat(bindings(), chat);
    expect(await markSessionSnapshotSleeping(db, bindings(), chat.chatSessionId)).toBe(true);
    const snapshot = await getRestorableSessionSnapshot(db, chat.chatSessionId);
    if (!snapshot) throw new Error('snapshot was not restorable');

    // The installation now allows less than the 4-byte archive that is already stored. The VM
    // agent refuses any download above `totalBudgetBytes`, so the answer must cover the archive.
    const lowered = bindings({ SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES: '2' });
    const restore = await sessionSnapshotRestoreResponse(
      lowered,
      chat.workspaceId,
      chat.chatSessionId,
      snapshot,
      'zstd'
    );
    expect(restore.available).toBe(true);
    expect(restore.config).toMatchObject({
      totalBudgetBytes: HOME.length,
      entryThresholdBytes: HOME.length,
    });
    expect(restore.download?.home).toContain('/session-snapshot/artifacts/home');

    // Control: a new save on the same installation gets the lowered limit.
    const next = await seedSleepingChat();
    const { prepared } = await saveChat(lowered, next);
    expect(prepared.config.totalBudgetBytes).toBe(2);
  });
});
