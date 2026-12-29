import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type DurabilityFoundationHooks, reportActivity } from '../../src/do/durability-foundation';
import { runMigrations } from '../../src/do/migrations';
import { recordTurnEnd } from '../../src/do/session-state';
import { terminalizeChatSessionActivity } from '../../src/do/session-state-prompt';
import { getSessionState } from '../../src/do/session-state-read';
import { createSqlStorage } from '../fixtures/sql-storage';

// Every agent start reports `recovering`: a chat's first start, the end of a wake and the
// return after a restart of the VM agent. Only the VM agent's restart report carries
// `agentRestartStartedAt`, and the browser says "Agent restarting" only while it is set.
// Real SQLite, real migrations, the real reporter, in the order the VM agent reports
// (session_restart_resume.go: noteRestart, the restored agent's own start, confirmRestart).
describe('session_state agent restart marker', () => {
  let db: Database.Database;
  let sql: SqlStorage;
  let hooks: DurabilityFoundationHooks;
  let broadcastEvent: ReturnType<typeof vi.fn>;
  const RESTART = 999_000;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    db = new Database(':memory:');
    sql = createSqlStorage(db);
    runMigrations(sql);
    broadcastEvent = vi.fn();
    hooks = {
      getProjectId: () => 'project',
      transactionSync: (fn) => db.transaction(fn)(),
      waitUntil: () => {},
      recalculateAlarm: async () => {},
      scheduleSummarySync: vi.fn(),
      broadcastEvent,
      armIdleCleanup: vi.fn(),
      nudgeDeliveries: () => 0,
    };
  });
  afterEach(() => {
    vi.useRealTimers();
    db.close();
  });

  function lastBroadcast() {
    const call = broadcastEvent.mock.calls.at(-1);
    expect(call?.[0]).toBe('session.activity');
    return call?.[1] as { activity: string; agentRestartStartedAt: number | null };
  }

  async function report(activity: string, agentRestartStartedAt?: number | null) {
    vi.advanceTimersByTime(100);
    await reportActivity(sql, hooks, 'acp-1', activity, {
      observedAt: Date.now(),
      ...(agentRestartStartedAt !== undefined ? { agentRestartStartedAt } : {}),
    });
  }

  it('a first start reports recovering without a restart', async () => {
    await report('recovering');
    expect(getSessionState(sql, 'acp-1')).toMatchObject({
      activity: 'recovering',
      agentRestartStartedAt: null,
    });
    expect(lastBroadcast()).toMatchObject({ activity: 'recovering', agentRestartStartedAt: null });
  });

  it('a restart is marked from its report through the restored agent own start, then cleared', async () => {
    await report('prompting');
    // noteRestart
    await report('recovering', RESTART);
    expect(getSessionState(sql, 'acp-1')).toMatchObject({
      activity: 'recovering',
      agentRestartStartedAt: RESTART,
    });
    expect(lastBroadcast()).toMatchObject({
      activity: 'recovering',
      agentRestartStartedAt: RESTART,
    });

    // The restored agent's own start (main's selection) reports recovering without the marker.
    await report('recovering');
    expect(getSessionState(sql, 'acp-1')?.agentRestartStartedAt).toBe(RESTART);
    expect(lastBroadcast()).toMatchObject({ agentRestartStartedAt: RESTART });

    // confirmRestart settles it with idle.
    await report('idle', RESTART);
    expect(getSessionState(sql, 'acp-1')).toMatchObject({
      activity: 'idle',
      agentRestartStartedAt: null,
    });
    expect(lastBroadcast()).toMatchObject({ activity: 'idle', agentRestartStartedAt: null });
  });

  it('a second restart while the chat is still recovering takes the newer start', async () => {
    await report('recovering', RESTART);
    await report('recovering');
    await report('recovering', RESTART + 50_000);
    expect(getSessionState(sql, 'acp-1')?.agentRestartStartedAt).toBe(RESTART + 50_000);
  });

  it('a later wake or start does not inherit an earlier restart', async () => {
    await report('recovering', RESTART);
    await report('idle', RESTART);
    // The next start, for example the end of a wake.
    await report('recovering');
    expect(getSessionState(sql, 'acp-1')).toMatchObject({
      activity: 'recovering',
      agentRestartStartedAt: null,
    });
    expect(lastBroadcast()).toMatchObject({ activity: 'recovering', agentRestartStartedAt: null });
  });

  it('a control-plane turn end leaves no restart behind for the next start', async () => {
    await report('recovering', RESTART);
    // The control plane ends the turn without going through the VM report path.
    expect(
      recordTurnEnd(sql, 'acp-1', {
        observedAt: Date.now() + 1,
        source: 'control_plane',
        reason: 'cancelled',
        guard: 'turn_start',
      })
    ).toBe(true);
    expect(getSessionState(sql, 'acp-1')).toMatchObject({
      activity: 'idle',
      agentRestartStartedAt: null,
    });
    await report('recovering');
    expect(getSessionState(sql, 'acp-1')?.agentRestartStartedAt).toBeNull();
  });

  it('a return that ends with the chat stopped leaves no restart behind for its wake', async () => {
    // The VM agent abandons a return without a settling report when SAM stopped or slept the
    // chat meanwhile; SAM's own stop is then the last write.
    await report('recovering', RESTART);
    expect(
      terminalizeChatSessionActivity(sql, 'acp-1', { activity: 'stopped', reason: 'sleep' })
    ).toBe(1);
    expect(getSessionState(sql, 'acp-1')).toMatchObject({
      activity: 'stopped',
      agentRestartStartedAt: null,
    });
    // The wake's own start.
    await report('recovering');
    expect(getSessionState(sql, 'acp-1')).toMatchObject({
      activity: 'recovering',
      agentRestartStartedAt: null,
    });
    expect(lastBroadcast()).toMatchObject({ activity: 'recovering', agentRestartStartedAt: null });
  });

  it('a marker sent with a non-recovering activity is not stored', async () => {
    await report('prompting', RESTART);
    expect(getSessionState(sql, 'acp-1')?.agentRestartStartedAt).toBeNull();
    await report('recovering');
    expect(getSessionState(sql, 'acp-1')?.agentRestartStartedAt).toBeNull();
  });
});
