import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import { describe, expect, it, vi } from 'vitest';

import * as schema from '../../src/db/schema';
import type { Env } from '../../src/env';
import { sessionSnapshotWakeCommitStatement } from '../../src/services/session-snapshot-wake-commit';
import {
  buildSessionSnapshotR2Key,
  claimSessionSnapshotRecovery,
  completeActiveSessionSnapshotAsDegraded,
  completeSessionSnapshotRecovery,
  DEFAULT_SESSION_SLEEP_AFTER_MS,
  DEFAULT_SESSION_SLEEP_MAX_ATTEMPTS,
  DEFAULT_SESSION_SNAPSHOT_JSON_BODY_MAX_BYTES,
  DEFAULT_SESSION_SNAPSHOT_R2_PREFIX,
  DEFAULT_SESSION_SNAPSHOT_TRANSFER_IDLE_TIMEOUT_MS,
  failSessionSnapshotRecovery,
  getSessionSnapshotConfig,
  isSessionSnapshotSleepReleasable,
  markSessionSnapshotAwakeInPlace,
  markSessionSnapshotSleeping,
  prepareSessionSnapshot,
  recordSessionSnapshotArtifactAuthorization,
  recordSessionSnapshotCaptureFailure,
  recordSessionSnapshotProgress,
  verifySessionSnapshotArtifactsForSleep,
} from '../../src/services/session-snapshots';
import { createSchemaTables, createSqliteD1 } from '../helpers/sqlite-d1';

function env(overrides: Partial<Env> = {}): Env {
  return overrides as Env;
}

describe('session snapshot config', () => {
  it('uses constitution-compliant defaults when env vars are absent', () => {
    const config = getSessionSnapshotConfig(env());

    // Save size and retention are admin settings: session-snapshot-limits.test.ts.
    expect(config).toEqual({
      transferIdleTimeoutMs: DEFAULT_SESSION_SNAPSHOT_TRANSFER_IDLE_TIMEOUT_MS,
      jsonBodyMaxBytes: DEFAULT_SESSION_SNAPSHOT_JSON_BODY_MAX_BYTES,
      r2Prefix: DEFAULT_SESSION_SNAPSHOT_R2_PREFIX,
    });
    expect(DEFAULT_SESSION_SLEEP_AFTER_MS).toBe(15 * 60 * 1000);
    expect(DEFAULT_SESSION_SLEEP_MAX_ATTEMPTS).toBe(9);
  });

  it('uses positive env overrides and sanitizes the R2 prefix', () => {
    const config = getSessionSnapshotConfig(
      env({
        SESSION_SNAPSHOT_TRANSFER_IDLE_TIMEOUT_MS: '890',
        SESSION_SNAPSHOT_JSON_BODY_MAX_BYTES: '1024',
        SESSION_SNAPSHOT_R2_PREFIX: '/tenant snapshots/private/',
      })
    );

    expect(config.transferIdleTimeoutMs).toBe(890);
    expect(config.jsonBodyMaxBytes).toBe(1024);
    expect(config.r2Prefix).toBe('tenant-snapshots/private');
  });
});

describe('session snapshot R2 keys', () => {
  it('derives immutable generation-qualified artifact keys', () => {
    const input = env({ SESSION_SNAPSHOT_R2_PREFIX: 'snapshots' });
    const generation = '01JGENERATION00000000000000';

    expect(buildSessionSnapshotR2Key(input, 'chat/../session 1', generation, 'home')).toBe(
      `snapshots/chat-..-session-1/${generation}/home.tar`
    );
    expect(buildSessionSnapshotR2Key(input, 'chat/../session 1', generation, 'wip')).toBe(
      `snapshots/chat-..-session-1/${generation}/wip.bundle`
    );
    expect(buildSessionSnapshotR2Key(input, 'chat/../session 1', generation, 'manifest')).toBe(
      `snapshots/chat-..-session-1/${generation}/manifest.json`
    );
  });
});

describe('session snapshot sleep artifact verification', () => {
  const generation = '01JGENERATION00000000000000';
  const sha = '4ea140588150773ce3aace786aeef7f4049ce100fa649c94fbbddb960f1da942';

  function checksum(hex: string): ArrayBuffer {
    return Uint8Array.from(hex.match(/.{2}/g) ?? [], (byte) => Number.parseInt(byte, 16)).buffer;
  }

  it('refuses to release compute from a transcript-only degraded snapshot', async () => {
    const testEnv = env({
      SESSION_SNAPSHOT_R2_PREFIX: 'snapshots',
      R2: {
        head: async (key: string) =>
          key.endsWith('/manifest.json') ? { size: 120, checksums: {} } : null,
      } as unknown as Env['R2'],
    });
    const snapshot = {
      workspaceId: 'workspace-1',
      chatSessionId: 'chat-1',
      status: 'degraded',
      degradation: 'transcript-only',
      snapshotGeneration: generation,
      manifestR2Key: buildSessionSnapshotR2Key(testEnv, 'chat-1', generation, 'manifest'),
      manifestJson: JSON.stringify({
        version: 1,
        chatSessionId: 'chat-1',
        workspaceId: 'workspace-1',
        status: 'degraded',
        degradation: 'transcript-only',
        skipped: [{ path: 'workspace-snapshot', reason: 'no progress' }],
        artifacts: {},
        createdAt: '2026-08-15T00:00:00.000Z',
      }),
      homeR2Key: null,
      homeSha256: null,
      wipR2Key: null,
      wipSha256: null,
    } as any;

    expect(isSessionSnapshotSleepReleasable(snapshot)).toBe(true);
    await expect(verifySessionSnapshotArtifactsForSleep(testEnv, snapshot)).resolves.toBe(false);
    await expect(
      verifySessionSnapshotArtifactsForSleep(testEnv, {
        ...snapshot,
        workspaceId: 'workspace-2',
      })
    ).resolves.toBe(false);
  });

  it('refuses to release compute when the final capture skipped home', async () => {
    const testEnv = env({
      SESSION_SNAPSHOT_R2_PREFIX: 'snapshots',
      R2: {
        head: async (key: string) =>
          key.endsWith('/manifest.json')
            ? { size: 120, checksums: {} }
            : key.endsWith('/wip.bundle')
              ? { size: 42, checksums: { sha256: checksum(sha) } }
              : null,
      } as unknown as Env['R2'],
    });
    const snapshot = {
      workspaceId: 'workspace-1',
      chatSessionId: 'chat-1',
      status: 'degraded',
      degradation: 'home-skipped',
      snapshotGeneration: generation,
      manifestR2Key: buildSessionSnapshotR2Key(testEnv, 'chat-1', generation, 'manifest'),
      manifestJson: JSON.stringify({
        version: 1,
        chatSessionId: 'chat-1',
        workspaceId: 'workspace-1',
        status: 'degraded',
        degradation: 'home-skipped',
        skipped: [{ path: '$HOME', reason: 'snapshot budget exhausted' }],
        artifacts: { wip: { sizeBytes: 42, sha256: sha } },
        createdAt: '2026-08-15T00:00:00.000Z',
      }),
      homeR2Key: null,
      homeSha256: null,
      wipR2Key: buildSessionSnapshotR2Key(testEnv, 'chat-1', generation, 'wip'),
      wipSha256: sha,
    } as any;

    await expect(verifySessionSnapshotArtifactsForSleep(testEnv, snapshot)).resolves.toBe(false);
    await expect(
      verifySessionSnapshotArtifactsForSleep(testEnv, { ...snapshot, wipSha256: '0'.repeat(64) })
    ).resolves.toBe(false);
  });

  it('allows completed direct-upload artifacts whose R2 HEAD has no stored checksum', async () => {
    const testEnv = env({
      SESSION_SNAPSHOT_R2_PREFIX: 'snapshots',
      R2: {
        head: async (key: string) =>
          key.endsWith('/manifest.json')
            ? { size: 120, checksums: {} }
            : key.endsWith('/home.tar')
              ? { size: 42, checksums: {} }
              : null,
      } as unknown as Env['R2'],
    });
    const snapshot = {
      workspaceId: 'workspace-1',
      chatSessionId: 'chat-1',
      status: 'available',
      degradation: 'none',
      snapshotGeneration: generation,
      manifestR2Key: buildSessionSnapshotR2Key(testEnv, 'chat-1', generation, 'manifest'),
      manifestJson: JSON.stringify({
        version: 1,
        chatSessionId: 'chat-1',
        workspaceId: 'workspace-1',
        status: 'available',
        degradation: 'none',
        skipped: [],
        artifacts: { home: { sizeBytes: 42, sha256: sha } },
        createdAt: '2026-08-15T00:00:00.000Z',
      }),
      homeR2Key: buildSessionSnapshotR2Key(testEnv, 'chat-1', generation, 'home'),
      homeSha256: sha,
      wipR2Key: null,
      wipSha256: null,
    } as any;

    await expect(verifySessionSnapshotArtifactsForSleep(testEnv, snapshot)).resolves.toBe(true);
    await expect(
      verifySessionSnapshotArtifactsForSleep(testEnv, {
        ...snapshot,
        workspaceId: 'another-workspace',
      })
    ).resolves.toBe(false);
    await expect(
      verifySessionSnapshotArtifactsForSleep(testEnv, {
        ...snapshot,
        manifestJson: snapshot.manifestJson.replace(sha, '0'.repeat(64)),
      })
    ).resolves.toBe(false);
    await expect(
      verifySessionSnapshotArtifactsForSleep(testEnv, {
        ...snapshot,
        manifestJson: JSON.stringify({
          version: 1,
          chatSessionId: 'chat-1',
          workspaceId: 'workspace-1',
          status: 'available',
          degradation: 'none',
          skipped: [],
          artifacts: { home: { sizeBytes: 41, sha256: sha } },
          createdAt: '2026-08-15T00:00:00.000Z',
        }),
      })
    ).resolves.toBe(false);
  });
});

describe('session snapshot progress persistence', () => {
  it('does not let a late prepare reopen a finalized sleeping snapshot', async () => {
    const sqlite = new Database(':memory:');
    try {
      createSchemaTables(sqlite, [
        schema.sessionSnapshots,
        schema.agentSessions,
        schema.projectDataSessionLocations,
        schema.workspaces,
        schema.nodes,
      ]);
      sqlite
        .prepare(
          `INSERT INTO session_snapshots
             (id, workspace_id, node_id, project_id, user_id, chat_session_id,
              agent_session_id, runtime, status, degradation, manifest_r2_key,
              manifest_json, snapshot_generation, capture_generation, expires_at,
              sleep_status, sleeping_at, updated_at)
           VALUES ('snapshot-1', 'workspace-1', 'node-1', 'project-1', 'user-1',
              'chat-1', 'agent-1', 'vm', 'degraded', 'transcript-only',
              'snapshots/chat-1/generation-final/manifest.json', '{"status":"degraded"}',
              'generation-final', NULL, '2026-08-20T00:00:00.000Z',
              'sleeping', '2026-08-15T00:00:00.000Z',
              '2026-08-15T00:00:00.000Z')`
        )
        .run();
      const testEnv = env({
        DATABASE: createSqliteD1(sqlite),
        SESSION_SNAPSHOT_R2_PREFIX: 'snapshots',
      });
      const db = drizzle(testEnv.DATABASE, { schema });

      await expect(
        prepareSessionSnapshot(db, testEnv, {
          workspaceId: 'workspace-1',
          nodeId: 'node-1',
          projectId: 'project-1',
          userId: 'user-1',
          chatSessionId: 'chat-1',
          agentSessionId: 'agent-1',
          runtime: 'vm',
        })
      ).rejects.toThrow('cannot start after sleep teardown');
      expect(
        sqlite
          .prepare(
            `SELECT status, degradation, snapshot_generation, capture_generation,
                    sleep_status, sleeping_at, manifest_json
               FROM session_snapshots WHERE id = 'snapshot-1'`
          )
          .get()
      ).toEqual({
        status: 'degraded',
        degradation: 'transcript-only',
        snapshot_generation: 'generation-final',
        capture_generation: null,
        sleep_status: 'sleeping',
        sleeping_at: '2026-08-15T00:00:00.000Z',
        manifest_json: '{"status":"degraded"}',
      });
    } finally {
      sqlite.close();
    }
  });

  it('does not let a capture reopen the generation after teardown claims stopping', async () => {
    const sqlite = new Database(':memory:');
    try {
      createSchemaTables(sqlite, [
        schema.sessionSnapshots,
        schema.agentSessions,
        schema.workspaces,
        schema.nodes,
      ]);
      sqlite
        .prepare(
          `INSERT INTO session_snapshots
        (id, workspace_id, node_id, project_id, user_id, chat_session_id,
         agent_session_id, runtime, status, degradation, manifest_r2_key,
         snapshot_generation, expires_at, sleep_status, updated_at)
        VALUES ('snapshot-1', 'workspace-1', 'node-1', 'project-1', 'user-1',
          'chat-1', 'agent-1', 'vm', 'available', 'none', 'manifest',
          'generation-final', '2026-08-20T00:00:00.000Z', 'stopping',
          '2026-08-15T00:00:00.000Z')`
        )
        .run();
      const testEnv = env({ DATABASE: createSqliteD1(sqlite) });
      await expect(
        prepareSessionSnapshot(drizzle(testEnv.DATABASE, { schema }), testEnv, {
          workspaceId: 'workspace-1',
          nodeId: 'node-1',
          projectId: 'project-1',
          userId: 'user-1',
          chatSessionId: 'chat-1',
          agentSessionId: 'agent-1',
          runtime: 'vm',
        })
      ).rejects.toThrow('cannot start after sleep teardown');
      expect(
        sqlite
          .prepare(
            `SELECT snapshot_generation, capture_generation FROM session_snapshots WHERE id = 'snapshot-1'`
          )
          .get()
      ).toEqual({ snapshot_generation: 'generation-final', capture_generation: null });
    } finally {
      sqlite.close();
    }
  });

  it('rejects preparation when sleep finalizes between the read and capture update', async () => {
    const sqlite = new Database(':memory:');
    try {
      createSchemaTables(sqlite, [
        schema.sessionSnapshots,
        schema.agentSessions,
        schema.workspaces,
        schema.nodes,

        schema.tasks,
      ]);
      sqlite
        .prepare(
          `INSERT INTO session_snapshots
        (id, workspace_id, node_id, project_id, user_id, chat_session_id,
         agent_session_id, runtime, status, degradation, manifest_r2_key,
         snapshot_generation, expires_at, sleep_status, updated_at)
        VALUES ('snapshot-1', 'workspace-1', 'node-1', 'project-1', 'user-1',
          'chat-1', 'agent-1', 'vm', 'available', 'none', 'manifest',
          'generation-final', '2026-08-20T00:00:00.000Z', 'preparing',
          '2026-08-15T00:00:00.000Z')`
        )
        .run();
      const d1 = createSqliteD1(sqlite);
      const database = {
        ...d1,
        prepare: (sql: string) => {
          const statement = d1.prepare(sql);
          if (!/update "session_snapshots"/i.test(sql)) return statement;
          return {
            ...statement,
            bind: (...params: unknown[]) => {
              const bound = statement.bind(...params);
              return {
                ...bound,
                run: async () => {
                  sqlite
                    .prepare(
                      `UPDATE session_snapshots SET sleep_status = 'sleeping',
                    sleeping_at = '2026-08-15T00:01:00.000Z' WHERE id = 'snapshot-1'`
                    )
                    .run();
                  return bound.run();
                },
              };
            },
          };
        },
      } as D1Database;
      const testEnv = env({ DATABASE: database });
      await expect(
        prepareSessionSnapshot(drizzle(database, { schema }), testEnv, {
          workspaceId: 'workspace-1',
          nodeId: 'node-1',
          projectId: 'project-1',
          userId: 'user-1',
          chatSessionId: 'chat-1',
          agentSessionId: 'agent-1',
          runtime: 'vm',
        })
      ).rejects.toThrow('lost the sleep teardown race');
      expect(
        sqlite
          .prepare(
            `SELECT snapshot_generation, capture_generation, sleep_status FROM session_snapshots WHERE id = 'snapshot-1'`
          )
          .get()
      ).toEqual({
        snapshot_generation: 'generation-final',
        capture_generation: null,
        sleep_status: 'sleeping',
      });
    } finally {
      sqlite.close();
    }
  });

  it('preserves a degraded checkpoint while opening a replacement capture generation', async () => {
    const sqlite = new Database(':memory:');
    try {
      createSchemaTables(sqlite, [
        schema.sessionSnapshots,
        schema.agentSessions,
        schema.workspaces,
        schema.nodes,

        schema.tasks,
      ]);
      sqlite
        .prepare(
          `INSERT INTO session_snapshots
             (id, workspace_id, node_id, project_id, user_id, chat_session_id,
              agent_session_id, runtime, status, degradation, manifest_r2_key,
              manifest_json, snapshot_generation, capture_generation, expires_at,
              updated_at)
           VALUES ('snapshot-1', 'workspace-old', 'node-old', 'project-1', 'user-1',
              'chat-1', 'agent-old', 'vm', 'degraded', 'home-skipped',
              'snapshots/chat-1/generation-old/manifest.json', '{"status":"degraded"}',
              'generation-old', NULL, '2026-08-20T00:00:00.000Z',
              '2026-08-15T00:00:00.000Z')`
        )
        .run();
      const testEnv = env({
        DATABASE: createSqliteD1(sqlite),
        SESSION_SNAPSHOT_R2_PREFIX: 'snapshots',
      });
      const db = drizzle(testEnv.DATABASE, { schema });

      const prepared = await prepareSessionSnapshot(db, testEnv, {
        workspaceId: 'workspace-new',
        nodeId: 'node-new',
        projectId: 'project-1',
        userId: 'user-1',
        chatSessionId: 'chat-1',
        agentSessionId: 'agent-new',
        runtime: 'vm',
      });

      const row = sqlite
        .prepare(
          `SELECT workspace_id, node_id, agent_session_id, status, degradation,
                  snapshot_generation, capture_generation, manifest_json
             FROM session_snapshots WHERE id = 'snapshot-1'`
        )
        .get();
      expect(row).toEqual({
        workspace_id: 'workspace-new',
        node_id: 'node-new',
        agent_session_id: 'agent-new',
        status: 'degraded',
        degradation: 'home-skipped',
        snapshot_generation: 'generation-old',
        capture_generation: prepared.generation,
        manifest_json: '{"status":"degraded"}',
      });
    } finally {
      sqlite.close();
    }
  });

  it('records progress and terminalizes the active generation even when a previous snapshot is available', async () => {
    const sqlite = new Database(':memory:');
    try {
      createSchemaTables(sqlite, [
        schema.sessionSnapshots,
        schema.agentSessions,
        schema.workspaces,
        schema.nodes,
      ]);
      sqlite
        .prepare(
          `INSERT INTO session_snapshots
             (id, workspace_id, user_id, chat_session_id, agent_session_id, runtime, status,
              degradation, manifest_r2_key, snapshot_generation, capture_generation, expires_at,
              updated_at)
           VALUES ('snapshot-1', 'workspace-1', 'user-1', 'chat-1', 'agent-1', 'vm',
              'available', 'none', 'snapshots/chat-1/previous/manifest.json', 'previous',
              'capture-1', '2026-08-20T00:00:00.000Z', '2026-08-15T00:00:00.000Z')`
        )
        .run();
      const r2 = { put: vi.fn(), delete: vi.fn(async () => undefined), head: vi.fn() };
      const testEnv = env({
        DATABASE: createSqliteD1(sqlite),
        R2: r2 as unknown as Env['R2'],
        SESSION_SNAPSHOT_R2_PREFIX: 'snapshots',
      });
      const db = drizzle(testEnv.DATABASE, { schema });

      await expect(
        recordSessionSnapshotProgress(db, {
          chatSessionId: 'chat-1',
          generation: 'capture-1',
          now: new Date('2026-08-15T00:01:00.000Z'),
        })
      ).resolves.toBe(true);
      expect(
        sqlite.prepare(`SELECT updated_at FROM session_snapshots WHERE id = 'snapshot-1'`).get()
      ).toEqual({ updated_at: '2026-08-15T00:01:00.000Z' });

      await expect(
        completeActiveSessionSnapshotAsDegraded(db, testEnv, {
          workspaceId: 'workspace-1',
          chatSessionId: 'chat-1',
          agentSessionId: 'agent-1',
          runtime: 'vm',
          captureGeneration: 'capture-1',
          acpSessionId: 'acp-1',
          agentType: 'openai-codex',
          reason: 'Workspace snapshot made no progress for 120000ms',
        })
      ).resolves.toBe('degraded');

      const row = sqlite
        .prepare(
          `SELECT status, degradation, snapshot_generation, capture_generation, manifest_json
           FROM session_snapshots WHERE id = 'snapshot-1'`
        )
        .get() as {
        status: string;
        degradation: string;
        snapshot_generation: string;
        capture_generation: string | null;
        manifest_json: string;
      };
      expect(row.status).toBe('degraded');
      expect(row.degradation).toBe('transcript-only');
      expect(row.snapshot_generation).toBe('capture-1');
      expect(row.capture_generation).toBeNull();
      expect(JSON.parse(row.manifest_json)).toMatchObject({
        status: 'degraded',
        degradation: 'transcript-only',
        artifacts: {},
      });
      expect(JSON.parse(row.manifest_json)).not.toHaveProperty('acpSessionId');
      expect(JSON.parse(row.manifest_json)).not.toHaveProperty('agentType');
      expect(r2.put).toHaveBeenCalledWith(
        'snapshots/chat-1/capture-1/manifest.json',
        expect.stringContaining('Workspace snapshot made no progress'),
        expect.objectContaining({ httpMetadata: { contentType: 'application/json' } })
      );
    } finally {
      sqlite.close();
    }
  });

  it('abandons a stalled capture instead of replacing a generation that holds a Git commit', async () => {
    const sqlite = new Database(':memory:');
    try {
      createSchemaTables(sqlite, [
        schema.sessionSnapshots,
        schema.agentSessions,
        schema.workspaces,
        schema.nodes,
      ]);
      sqlite
        .prepare(
          `INSERT INTO session_snapshots
             (id, workspace_id, user_id, chat_session_id, agent_session_id, runtime, status,
              degradation, manifest_r2_key, snapshot_generation, capture_generation, base_commit,
              wip_r2_key, wip_sha256, expires_at, updated_at)
           VALUES ('snapshot-1', 'workspace-1', 'user-1', 'chat-1', 'agent-1', 'vm',
              'degraded', 'home-skipped', 'snapshots/chat-1/previous/manifest.json', 'previous',
              'capture-1', ?, 'snapshots/chat-1/previous/wip.bundle', ?,
              '2026-08-20T00:00:00.000Z', '2026-08-15T00:00:00.000Z')`
        )
        .run('b'.repeat(40), 'cd'.repeat(32));
      const r2 = { put: vi.fn(), delete: vi.fn(async () => undefined), head: vi.fn() };
      const testEnv = env({
        DATABASE: createSqliteD1(sqlite),
        R2: r2 as unknown as Env['R2'],
        SESSION_SNAPSHOT_R2_PREFIX: 'snapshots',
      });
      const db = drizzle(testEnv.DATABASE, { schema });

      await expect(
        completeActiveSessionSnapshotAsDegraded(db, testEnv, {
          workspaceId: 'workspace-1',
          chatSessionId: 'chat-1',
          agentSessionId: 'agent-1',
          runtime: 'vm',
          captureGeneration: 'capture-1',
          reason: 'Workspace snapshot made no progress for 120000ms',
        })
      ).resolves.toBe('abandoned');

      expect(
        sqlite
          .prepare(
            `SELECT status, degradation, snapshot_generation, capture_generation, base_commit, wip_r2_key
             FROM session_snapshots WHERE id = 'snapshot-1'`
          )
          .get()
      ).toEqual({
        status: 'degraded',
        degradation: 'home-skipped',
        snapshot_generation: 'previous',
        capture_generation: null,
        base_commit: 'b'.repeat(40),
        wip_r2_key: 'snapshots/chat-1/previous/wip.bundle',
      });
      // No transcript-only manifest was written over it, and only the abandoned
      // generation's own uploads were deleted.
      expect(r2.put).not.toHaveBeenCalled();
      expect(r2.delete).toHaveBeenCalledWith([
        'snapshots/chat-1/capture-1/home.tar',
        'snapshots/chat-1/capture-1/wip.bundle',
        'snapshots/chat-1/capture-1/manifest.json',
      ]);
    } finally {
      sqlite.close();
    }
  });

  it('records direct-upload authorization only for the active capture generation', async () => {
    const sqlite = new Database(':memory:');
    try {
      const sha = '4ea140588150773ce3aace786aeef7f4049ce100fa649c94fbbddb960f1da942';
      createSchemaTables(sqlite, [
        schema.sessionSnapshots,
        schema.agentSessions,
        schema.workspaces,
        schema.nodes,
      ]);
      const r2 = { put: vi.fn(), delete: vi.fn(async () => undefined), head: vi.fn() };
      const testEnv = env({
        DATABASE: createSqliteD1(sqlite),
        R2: r2 as unknown as Env['R2'],
        SESSION_SNAPSHOT_R2_PREFIX: 'snapshots',
      });
      const db = drizzle(testEnv.DATABASE, { schema });
      const prepared = await prepareSessionSnapshot(db, testEnv, {
        workspaceId: 'workspace-1',
        nodeId: 'node-1',
        projectId: 'project-1',
        userId: 'user-1',
        chatSessionId: 'chat-1',
        agentSessionId: 'agent-1',
        runtime: 'vm',
      });

      await expect(
        recordSessionSnapshotArtifactAuthorization(db, {
          chatSessionId: 'chat-1',
          generation: 'stale-generation',
          artifact: 'home',
          sizeBytes: 4,
          sha256: sha,
        })
      ).resolves.toBe(false);
      await expect(
        recordSessionSnapshotArtifactAuthorization(db, {
          chatSessionId: 'chat-1',
          generation: prepared.generation,
          artifact: 'home',
          sizeBytes: 4,
          sha256: sha.toUpperCase(),
        })
      ).resolves.toBe(true);

      expect(
        sqlite
          .prepare(
            `SELECT authorized_home_bytes, authorized_home_sha256,
                    authorized_wip_bytes, authorized_wip_sha256
             FROM session_snapshots WHERE chat_session_id = 'chat-1'`
          )
          .get()
      ).toEqual({
        authorized_home_bytes: 4,
        authorized_home_sha256: sha,
        authorized_wip_bytes: null,
        authorized_wip_sha256: null,
      });
    } finally {
      sqlite.close();
    }
  });

  it('records capture failure only for the active capture generation', async () => {
    const sqlite = new Database(':memory:');
    try {
      createSchemaTables(sqlite, [
        schema.sessionSnapshots,
        schema.agentSessions,
        schema.workspaces,
        schema.nodes,
      ]);
      sqlite
        .prepare(
          `INSERT INTO session_snapshots
             (id, workspace_id, user_id, chat_session_id, agent_session_id, runtime, status,
              degradation, manifest_r2_key, snapshot_generation, capture_generation, expires_at,
              updated_at)
           VALUES ('snapshot-1', 'workspace-1', 'user-1', 'chat-1', 'agent-1', 'vm',
              'available', 'none', 'snapshots/chat-1/previous/manifest.json', 'previous',
              'capture-1', '2026-08-20T00:00:00.000Z', '2026-08-15T00:00:00.000Z')`
        )
        .run();
      const testEnv = env({
        DATABASE: createSqliteD1(sqlite),
        SESSION_LIFECYCLE_ERROR_MAX_LENGTH: '24',
      });
      const db = drizzle(testEnv.DATABASE, { schema });

      await expect(
        recordSessionSnapshotCaptureFailure(db, testEnv, {
          chatSessionId: 'chat-1',
          generation: 'stale-capture',
          error: 'this should not be recorded',
        })
      ).resolves.toBe(false);

      await expect(
        recordSessionSnapshotCaptureFailure(db, testEnv, {
          chatSessionId: 'chat-1',
          generation: 'capture-1',
          error: 'real capture failure with sensitive tail',
          now: new Date('2026-08-15T00:01:00.000Z'),
        })
      ).resolves.toBe(true);

      expect(
        sqlite
          .prepare(
            `SELECT capture_error, updated_at FROM session_snapshots WHERE id = 'snapshot-1'`
          )
          .get()
      ).toEqual({
        capture_error: 'real capture failure wit',
        updated_at: '2026-08-15T00:01:00.000Z',
      });
    } finally {
      sqlite.close();
    }
  });
});

describe('session snapshot recovery lifecycle', () => {
  it('allows a degraded sleeping snapshot to be claimed for wake', async () => {
    const sqlite = new Database(':memory:');
    try {
      createSchemaTables(sqlite, [
        schema.sessionSnapshots,
        schema.agentSessions,
        schema.projectDataSessionLocations,

        schema.workspaces,
        schema.nodes,
      ]);
      sqlite
        .prepare(
          `INSERT INTO session_snapshots
             (id, workspace_id, node_id, project_id, user_id, chat_session_id,
              agent_session_id, runtime, status, degradation, manifest_r2_key,
              manifest_json, snapshot_generation, expires_at, sleep_status,
              sleeping_at, recovery_attempts, updated_at)
           VALUES ('snapshot-1', 'workspace-1', 'node-1', 'project-1', 'user-1',
              'chat-1', 'agent-1', 'vm', 'degraded', 'transcript-only',
              'snapshots/chat-1/generation-final/manifest.json', '{"status":"degraded"}',
              'generation-final', '2026-08-20T00:00:00.000Z', 'sleeping',
              '2026-08-15T00:00:00.000Z', 0, '2026-08-15T00:00:00.000Z')`
        )
        .run();
      const testEnv = env({ DATABASE: createSqliteD1(sqlite) });
      const db = drizzle(testEnv.DATABASE, { schema });

      await expect(
        claimSessionSnapshotRecovery(db, testEnv, {
          chatSessionId: 'chat-1',
          userId: 'user-1',
          taskId: 'wake-task-1',
          now: new Date('2026-08-15T00:05:00.000Z'),
        })
      ).resolves.toEqual({ status: 'claimed', taskId: 'wake-task-1' });

      expect(
        sqlite
          .prepare(
            `SELECT recovery_status, recovery_task_id, recovery_attempts, recovery_error
               FROM session_snapshots WHERE id = 'snapshot-1'`
          )
          .get()
      ).toEqual({
        recovery_status: 'waking',
        recovery_task_id: 'wake-task-1',
        recovery_attempts: 1,
        recovery_error: null,
      });
    } finally {
      sqlite.close();
    }
  });

  it('does not claim recovery when the guarded source task is terminal', async () => {
    const sqlite = new Database(':memory:');
    try {
      createSchemaTables(sqlite, [
        schema.sessionSnapshots,
        schema.tasks,
        schema.projectDataSessionLocations,

        schema.workspaces,
        schema.nodes,
      ]);
      sqlite
        .prepare(
          `INSERT INTO tasks
             (id, project_id, user_id, chat_session_id, title, status, priority,
              task_mode, dispatch_depth, triggered_by, created_by, created_at, updated_at)
           VALUES ('parent-1', 'project-1', 'user-1', 'chat-1', 'Parent', 'completed', 0,
                   'task', 0, 'mcp', 'user-1', '2026-08-15T00:00:00.000Z',
                   '2026-08-15T00:00:00.000Z')`
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO session_snapshots
             (id, workspace_id, node_id, project_id, user_id, chat_session_id,
              agent_session_id, runtime, status, degradation, manifest_r2_key,
              manifest_json, snapshot_generation, expires_at, sleep_status,
              sleeping_at, recovery_attempts, updated_at)
           VALUES ('snapshot-guarded', 'workspace-1', 'node-1', 'project-1', 'user-1',
              'chat-1', 'agent-1', 'vm', 'available', 'none',
              'snapshots/chat-1/generation-final/manifest.json', '{"status":"available"}',
              'generation-final', '2026-08-20T00:00:00.000Z', 'sleeping',
              '2026-08-15T00:00:00.000Z', 0, '2026-08-15T00:00:00.000Z')`
        )
        .run();
      const testEnv = env({ DATABASE: createSqliteD1(sqlite) });
      const db = drizzle(testEnv.DATABASE, { schema });

      await expect(
        claimSessionSnapshotRecovery(db, testEnv, {
          chatSessionId: 'chat-1',
          userId: 'user-1',
          taskId: 'wake-task-guarded',
          now: new Date('2026-08-15T00:05:00.000Z'),
          sourceTaskGuard: {
            taskId: 'parent-1',
            projectId: 'project-1',
            chatSessionId: 'chat-1',
          },
        })
      ).resolves.toEqual({ status: 'unavailable', reason: 'source_task_not_wakeable' });
      expect(
        sqlite
          .prepare(
            `SELECT recovery_status, recovery_task_id, recovery_attempts
             FROM session_snapshots WHERE id = 'snapshot-guarded'`
          )
          .get()
      ).toEqual({ recovery_status: null, recovery_task_id: null, recovery_attempts: 0 });
    } finally {
      sqlite.close();
    }
  });

  it('keeps a guarded source wakeable after its recovery task takes the session binding', async () => {
    const sqlite = new Database(':memory:');
    try {
      createSchemaTables(sqlite, [
        schema.sessionSnapshots,
        schema.tasks,
        schema.projectDataSessionLocations,

        schema.workspaces,
        schema.nodes,
      ]);
      sqlite.exec(`
        INSERT INTO tasks
          (id, project_id, user_id, chat_session_id, recovery_source_task_id, title,
           status, priority, task_mode, dispatch_depth, triggered_by, created_by,
           created_at, updated_at)
        VALUES
          ('parent-1', 'project-1', 'user-1', NULL, NULL, 'Parent',
           'awaiting_followup', 0, 'conversation', 0, 'mcp', 'user-1',
           '2026-08-15T00:00:00.000Z', '2026-08-15T00:00:00.000Z'),
          ('wake-task-1', 'project-1', 'user-1', 'chat-1', 'parent-1', 'Recovery',
           'queued', 0, 'conversation', 0, 'session-recovery', 'user-1',
           '2026-08-15T00:01:00.000Z', '2026-08-15T00:01:00.000Z');

        INSERT INTO session_snapshots
          (id, workspace_id, node_id, project_id, user_id, chat_session_id,
           agent_session_id, runtime, status, degradation, manifest_r2_key,
           manifest_json, snapshot_generation, expires_at, sleep_status, sleeping_at,
           recovery_attempts, updated_at)
        VALUES
          ('snapshot-recovery-owner', 'workspace-1', 'node-1', 'project-1', 'user-1',
           'chat-1', 'agent-1', 'vm', 'available', 'none',
           'snapshots/chat-1/generation-final/manifest.json', '{"status":"available"}',
           'generation-final', '2026-08-20T00:00:00.000Z', 'sleeping',
           '2026-08-15T00:00:00.000Z', 0, '2026-08-15T00:00:00.000Z');
      `);
      const testEnv = env({ DATABASE: createSqliteD1(sqlite) });
      const db = drizzle(testEnv.DATABASE, { schema });

      await expect(
        claimSessionSnapshotRecovery(db, testEnv, {
          chatSessionId: 'chat-1',
          userId: 'user-1',
          taskId: 'wake-task-2',
          now: new Date('2026-08-15T00:05:00.000Z'),
          sourceTaskGuard: {
            taskId: 'parent-1',
            projectId: 'project-1',
            chatSessionId: 'chat-1',
          },
        })
      ).resolves.toEqual({ status: 'claimed', taskId: 'wake-task-2' });
    } finally {
      sqlite.close();
    }
  });

  it('retains the sleeping claim when only the snapshot files were restored', async () => {
    const sqlite = new Database(':memory:');
    try {
      createSchemaTables(sqlite, [
        schema.sessionSnapshots,
        schema.agentSessions,
        schema.projectDataSessionLocations,

        schema.workspaces,
        schema.nodes,
      ]);
      sqlite
        .prepare(
          `INSERT INTO session_snapshots
             (id, workspace_id, node_id, project_id, user_id, chat_session_id,
              agent_session_id, runtime, status, degradation, manifest_r2_key,
              manifest_json, snapshot_generation, expires_at, sleep_status,
              sleeping_at, recovery_status, recovery_task_id, recovery_workspace_id,
              recovery_attempts, updated_at)
           VALUES ('snapshot-1', 'workspace-old', 'node-1', 'project-1', 'user-1',
              'chat-1', 'agent-1', 'vm', 'degraded', 'transcript-only',
              'snapshots/chat-1/generation-final/manifest.json', '{"status":"degraded"}',
              'generation-final', '2026-08-20T00:00:00.000Z', 'sleeping',
              '2026-08-15T00:00:00.000Z', 'waking', 'wake-task-1',
              'workspace-new', 1, '2026-08-15T00:00:00.000Z')`
        )
        .run();
      const testEnv = env({ DATABASE: createSqliteD1(sqlite) });
      const db = drizzle(testEnv.DATABASE, { schema });

      await expect(
        completeSessionSnapshotRecovery(db, 'chat-1', 'wake-task-1', 'workspace-new')
      ).resolves.toBe(true);

      expect(
        sqlite
          .prepare(
            `SELECT recovery_status, recovery_task_id, recovery_workspace_id,
                    recovery_error, sleep_status, sleep_error, sleeping_at, restored_at
               FROM session_snapshots WHERE id = 'snapshot-1'`
          )
          .get()
      ).toEqual({
        recovery_status: 'restored',
        recovery_task_id: 'wake-task-1',
        recovery_workspace_id: 'workspace-new',
        recovery_error: null,
        sleep_status: 'sleeping',
        sleep_error: null,
        sleeping_at: '2026-08-15T00:00:00.000Z',
        restored_at: expect.any(String),
      });
    } finally {
      sqlite.close();
    }
  });

  it('conditionally commits guarded recovery only while the exact source remains live', async () => {
    const sqlite = new Database(':memory:');
    try {
      createSchemaTables(sqlite, [
        schema.sessionSnapshots,
        schema.tasks,
        schema.workspaces,
        schema.nodes,
      ]);
      sqlite.exec(`
        INSERT INTO tasks
          (id, project_id, user_id, chat_session_id, recovery_source_task_id, title,
           status, priority, task_mode, dispatch_depth, triggered_by, created_by,
           created_at, updated_at)
        VALUES
          ('parent-guard', 'project-1', 'user-1', NULL, NULL, 'Parent',
           'completed', 0, 'conversation', 0, 'mcp', 'user-1',
           '2026-08-15T00:00:00.000Z', '2026-08-15T00:00:00.000Z'),
          ('wake-task-guard', 'project-1', 'user-1', 'chat-1', 'parent-guard', 'Recovery',
           'delegated', 0, 'conversation', 0, 'session-recovery', 'user-1',
           '2026-08-15T00:01:00.000Z', '2026-08-15T00:01:00.000Z');

        INSERT INTO session_snapshots
          (id, workspace_id, node_id, project_id, user_id, chat_session_id,
           agent_session_id, runtime, status, degradation, manifest_r2_key,
           manifest_json, snapshot_generation, expires_at, sleep_status, sleeping_at,
           recovery_status, recovery_task_id, recovery_workspace_id,
           recovery_attempts, updated_at)
        VALUES
          ('snapshot-guard-commit', 'workspace-old', 'node-1', 'project-1', 'user-1',
           'chat-1', 'agent-1', 'vm', 'available', 'none',
           'snapshots/chat-1/generation-final/manifest.json', '{"status":"available"}',
           'generation-final', '2026-08-20T00:00:00.000Z', 'sleeping',
           '2026-08-15T00:00:00.000Z', 'waking', 'wake-task-guard',
           'workspace-new', 1, '2026-08-15T00:00:00.000Z');
      `);
      const testEnv = env({ DATABASE: createSqliteD1(sqlite) });
      const db = drizzle(testEnv.DATABASE, { schema });

      await expect(
        completeSessionSnapshotRecovery(
          db,
          'chat-1',
          'wake-task-guard',
          'workspace-new',
          'parent-guard'
        )
      ).resolves.toBe(false);
      expect(
        sqlite
          .prepare(
            `SELECT recovery_status, sleeping_at FROM session_snapshots
              WHERE id = 'snapshot-guard-commit'`
          )
          .get()
      ).toEqual({
        recovery_status: 'waking',
        sleeping_at: '2026-08-15T00:00:00.000Z',
      });

      sqlite
        .prepare(`UPDATE tasks SET status = 'awaiting_followup' WHERE id = 'parent-guard'`)
        .run();
      await expect(
        completeSessionSnapshotRecovery(
          db,
          'chat-1',
          'wake-task-guard',
          'workspace-new',
          'parent-guard'
        )
      ).resolves.toBe(true);
    } finally {
      sqlite.close();
    }
  });

  it('can fail a restored claim left behind by a crash before TaskRunner marker cleanup', async () => {
    const sqlite = new Database(':memory:');
    try {
      createSchemaTables(sqlite, [
        schema.sessionSnapshots,
        schema.agentSessions,
        schema.projectDataSessionLocations,

        schema.workspaces,
        schema.nodes,
      ]);
      sqlite.exec(`
        INSERT INTO session_snapshots
          (id, workspace_id, project_id, user_id, chat_session_id, runtime, status,
           degradation, manifest_r2_key, expires_at, recovery_status,
           recovery_task_id, recovery_attempts, updated_at)
        VALUES
          ('snapshot-restored-crash', 'workspace-old', 'project-1', 'user-1',
           'chat-restored-crash', 'vm', 'available', 'none',
           'snapshots/chat-restored-crash/manifest.json',
           '2026-08-20T00:00:00.000Z', 'restored', 'recovery-restored-crash', 1,
           '2026-08-16T00:02:00.000Z');
      `);
      const testEnv = env({ DATABASE: createSqliteD1(sqlite) });
      const db = drizzle(testEnv.DATABASE, { schema });

      await failSessionSnapshotRecovery(
        db,
        testEnv,
        'chat-restored-crash',
        'recovery-restored-crash',
        'source authority revoked'
      );

      expect(
        sqlite
          .prepare(
            `SELECT recovery_status, recovery_error
               FROM session_snapshots WHERE id = 'snapshot-restored-crash'`
          )
          .get()
      ).toEqual({
        recovery_status: 'failed',
        recovery_error: 'source authority revoked',
      });
    } finally {
      sqlite.close();
    }
  });

  it('resets recovery_attempts on successful wake so the 4th cycle still succeeds', async () => {
    const sqlite = new Database(':memory:');
    try {
      createSchemaTables(sqlite, [
        schema.sessionSnapshots,
        schema.tasks,
        schema.agentSessions,
        schema.projectDataSessionLocations,

        schema.workspaces,
        schema.nodes,
      ]);
      sqlite
        .prepare(
          `INSERT INTO session_snapshots
             (id, workspace_id, node_id, project_id, user_id, chat_session_id,
              agent_session_id, runtime, status, degradation, manifest_r2_key,
              manifest_json, snapshot_generation, expires_at, sleep_status,
              sleeping_at, recovery_attempts, updated_at)
           VALUES ('snapshot-cycle', 'workspace-1', 'node-1', 'project-1', 'user-1',
              'chat-cycle', 'agent-1', 'vm', 'available', 'none',
              'snapshots/chat-cycle/manifest.json', '{"status":"available"}',
              'generation-final', '2026-09-01T00:00:00.000Z', 'sleeping',
              '2026-08-15T00:00:00.000Z', 0, '2026-08-15T00:00:00.000Z')`
        )
        .run();
      const testEnv = env({ DATABASE: createSqliteD1(sqlite) });
      const db = drizzle(testEnv.DATABASE, { schema });

      for (let cycle = 1; cycle <= 4; cycle++) {
        const claimResult = await claimSessionSnapshotRecovery(db, testEnv, {
          chatSessionId: 'chat-cycle',
          userId: 'user-1',
          taskId: `wake-${cycle}`,
          now: new Date(`2026-08-15T0${cycle}:00:00.000Z`),
        });
        expect(claimResult, `cycle ${cycle} claim`).toEqual({
          status: 'claimed',
          taskId: `wake-${cycle}`,
        });

        const afterClaim = sqlite
          .prepare(`SELECT recovery_attempts FROM session_snapshots WHERE id = 'snapshot-cycle'`)
          .get() as { recovery_attempts: number };
        expect(afterClaim.recovery_attempts, `cycle ${cycle} attempts after claim`).toBe(1);

        await completeSessionSnapshotRecovery(
          db,
          'chat-cycle',
          `wake-${cycle}`,
          `workspace-new-${cycle}`
        );

        expect(sqlite.prepare('SELECT recovery_attempts FROM session_snapshots').get()).toEqual({
          recovery_attempts: 1,
        });
        const startedAt = new Date().toISOString();
        sqlite
          .prepare(
            `INSERT INTO tasks (id, project_id, user_id, chat_session_id, workspace_id, status)
          VALUES (?, 'project-1', 'user-1', 'chat-cycle', ?, 'delegated')`
          )
          .run(`wake-${cycle}`, `workspace-new-${cycle}`);
        const snapshot = await db.select().from(schema.sessionSnapshots).get();
        await testEnv.DATABASE.batch([
          testEnv.DATABASE.prepare(
            "UPDATE tasks SET status = 'in_progress', started_at = ? WHERE id = ? AND status = 'delegated'"
          ).bind(startedAt, `wake-${cycle}`),
          sessionSnapshotWakeCommitStatement(testEnv.DATABASE, {
            taskId: `wake-${cycle}`,
            projectId: 'project-1',
            chatSessionId: 'chat-cycle',
            workspaceId: `workspace-new-${cycle}`,
            recoveryAttemptId: snapshot?.recoveryAttemptId ?? null,
            startedAt,
          }),
        ]);

        const afterComplete = sqlite
          .prepare(
            `SELECT recovery_attempts, recovery_status, sleep_status, sleeping_at
               FROM session_snapshots WHERE id = 'snapshot-cycle'`
          )
          .get() as {
          recovery_attempts: number;
          recovery_status: string;
          sleep_status: string | null;
          sleeping_at: string | null;
        };
        expect(afterComplete.recovery_attempts, `cycle ${cycle} attempts after complete`).toBe(0);
        expect(afterComplete.recovery_status).toBe('restored');
        expect(afterComplete.sleep_status).toBeNull();
        expect(afterComplete.sleeping_at).toBeNull();

        if (cycle < 4) {
          sqlite
            .prepare(
              `UPDATE session_snapshots SET
                 sleep_status = 'sleeping',
                 sleeping_at = '2026-08-15T0${cycle}:30:00.000Z',
                 recovery_status = NULL,
                 recovery_task_id = NULL,
                 recovery_workspace_id = NULL,
                 recovery_claimed_at = NULL
               WHERE id = 'snapshot-cycle'`
            )
            .run();
        }
      }
    } finally {
      sqlite.close();
    }
  });

  it('resets recovery_attempts on in-place wake (markSessionSnapshotAwakeInPlace)', async () => {
    const sqlite = new Database(':memory:');
    try {
      createSchemaTables(sqlite, [
        schema.sessionSnapshots,
        schema.agentSessions,
        schema.projectDataSessionLocations,
        schema.tasks,
        schema.workspaces,
        schema.nodes,
      ]);
      sqlite
        .prepare(
          `INSERT INTO session_snapshots
             (id, workspace_id, node_id, project_id, user_id, chat_session_id,
              agent_session_id, runtime, status, degradation, manifest_r2_key,
              manifest_json, snapshot_generation, expires_at, sleep_status,
              sleeping_at, recovery_attempts, updated_at)
           VALUES ('snapshot-inplace', 'workspace-1', 'node-1', 'project-1', 'user-1',
              'chat-inplace', 'agent-1', 'cf-container', 'available', 'none',
              'snapshots/chat-inplace/manifest.json', '{"status":"available"}',
              'generation-final', '2026-09-01T00:00:00.000Z', 'sleeping',
              '2026-08-15T00:00:00.000Z', 2, '2026-08-15T00:00:00.000Z')`
        )
        .run();
      const testEnv = env({ DATABASE: createSqliteD1(sqlite) });

      expect(
        await markSessionSnapshotAwakeInPlace(testEnv, 'chat-inplace', 'wake-task-ip', 'ws-new')
      ).toBe(false);
      expect(
        sqlite
          .prepare("SELECT recovery_attempts FROM session_snapshots WHERE id='snapshot-inplace'")
          .get()
      ).toEqual({ recovery_attempts: 2 });
      await markSessionSnapshotAwakeInPlace(testEnv, 'chat-inplace', 'wake-task-ip', 'workspace-1');

      const row = sqlite
        .prepare(
          `SELECT recovery_attempts, recovery_status, sleep_status, sleeping_at, sleep_attempts
             FROM session_snapshots WHERE id = 'snapshot-inplace'`
        )
        .get() as {
        recovery_attempts: number;
        recovery_status: string;
        sleep_status: string | null;
        sleeping_at: string | null;
        sleep_attempts: number;
      };
      expect(row.recovery_attempts).toBe(0);
      expect(row.recovery_status).toBe('restored');
      expect(row.sleep_status).toBeNull();
      expect(row.sleeping_at).toBeNull();
      expect(row.sleep_attempts).toBe(0);
    } finally {
      sqlite.close();
    }
  });

  it('advances restored_at only when an in-place wake finds the session asleep', async () => {
    // `commitContainerWake` runs on every delivery attempt to an Instant session,
    // awake or not. Only the attempt that finds it asleep is a restore; the rest
    // must not re-date it (a failed task's preservation wait is dated by it).
    vi.useFakeTimers({ toFake: ['Date'] });
    const sqlite = new Database(':memory:');
    try {
      createSchemaTables(sqlite, [
        schema.sessionSnapshots,
        schema.agentSessions,
        schema.projectDataSessionLocations,
        schema.tasks,
        schema.workspaces,
        schema.nodes,
      ]);
      sqlite
        .prepare(
          `INSERT INTO session_snapshots
             (id, project_id, workspace_id, user_id, chat_session_id, runtime, status, degradation,
              manifest_r2_key, expires_at, sleep_status, sleeping_at, recovery_attempts, updated_at)
           VALUES ('snap-wake', 'proj-1', 'ws-1', 'user-1', 'chat-wake', 'cf-container', 'available',
                   'none', 'm.json', '2099-01-01T00:00:00.000Z', 'sleeping',
                   '2026-08-15T00:00:00.000Z', 0, '2026-08-15T00:00:00.000Z')`
        )
        .run();
      const testEnv = env({ DATABASE: createSqliteD1(sqlite) });
      const restoredAt = () =>
        sqlite
          .prepare(
            `SELECT restored_at, sleeping_at, recovery_status FROM session_snapshots
             WHERE chat_session_id = 'chat-wake'`
          )
          .get();

      vi.setSystemTime(new Date('2026-08-15T01:00:00.000Z'));
      await markSessionSnapshotAwakeInPlace(testEnv, 'chat-wake', 'task-1', 'ws-1');
      expect(restoredAt()).toEqual({
        restored_at: '2026-08-15T01:00:00.000Z',
        sleeping_at: null,
        recovery_status: 'restored',
      });

      // A later delivery attempt to the now-awake session.
      vi.setSystemTime(new Date('2026-08-15T09:00:00.000Z'));
      await markSessionSnapshotAwakeInPlace(testEnv, 'chat-wake', 'task-1', 'ws-1');
      expect(restoredAt()).toEqual({
        restored_at: '2026-08-15T01:00:00.000Z',
        sleeping_at: null,
        recovery_status: 'restored',
      });
    } finally {
      sqlite.close();
      vi.useRealTimers();
    }
  });

  it('fences snapshot recovery claims and in-place wake while ProjectData archive migration owns the session', async () => {
    const sqlite = new Database(':memory:');
    try {
      createSchemaTables(sqlite, [
        schema.sessionSnapshots,
        schema.agentSessions,
        schema.projectDataSessionLocations,
        schema.tasks,
        schema.workspaces,
        schema.nodes,
      ]);
      sqlite
        .prepare(
          `INSERT INTO session_snapshots
             (id, workspace_id, node_id, project_id, user_id, chat_session_id,
              agent_session_id, runtime, status, degradation, manifest_r2_key,
              manifest_json, snapshot_generation, expires_at, sleep_status,
              sleeping_at, recovery_attempts, updated_at)
           VALUES ('snapshot-archive-fenced', 'workspace-1', 'node-1', 'project-1', 'user-1',
              'chat-archive-fenced', 'agent-1', 'cf-container', 'available', 'none',
              'snapshots/chat-archive-fenced/manifest.json', '{"status":"available"}',
              'generation-final', '2026-09-01T00:00:00.000Z', 'sleeping',
              '2026-08-15T00:00:00.000Z', 0, '2026-08-15T00:00:00.000Z')`
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO project_data_session_locations
             (project_id, session_id, location_state, owner_kind, owner_name,
              generation, migration_id, routing_schema_version, updated_at)
           VALUES ('project-1', 'chat-archive-fenced', 'migrating', 'archive_shard',
                   'project-1:archive:g1:s0', 1, 'migration-1', 1, 1)`
        )
        .run();
      const testEnv = env({ DATABASE: createSqliteD1(sqlite) });
      const db = drizzle(testEnv.DATABASE, { schema });

      await expect(
        claimSessionSnapshotRecovery(db, testEnv, {
          chatSessionId: 'chat-archive-fenced',
          userId: 'user-1',
          taskId: 'wake-task',
          now: new Date('2026-08-15T01:00:00.000Z'),
        })
      ).resolves.toEqual({ status: 'unavailable', reason: 'archive_migration_fenced' });

      await markSessionSnapshotAwakeInPlace(
        testEnv,
        'chat-archive-fenced',
        'wake-task',
        'workspace-new'
      );

      const row = sqlite
        .prepare(
          `SELECT recovery_status, sleep_status, sleeping_at, recovery_workspace_id
             FROM session_snapshots WHERE id = 'snapshot-archive-fenced'`
        )
        .get() as {
        recovery_status: string | null;
        sleep_status: string | null;
        sleeping_at: string | null;
        recovery_workspace_id: string | null;
      };
      expect(row).toEqual({
        recovery_status: null,
        sleep_status: 'sleeping',
        sleeping_at: '2026-08-15T00:00:00.000Z',
        recovery_workspace_id: null,
      });
    } finally {
      sqlite.close();
    }
  });

  it('3 consecutive failed wakes exhaust the budget — 4th claim is rejected', async () => {
    const sqlite = new Database(':memory:');
    try {
      createSchemaTables(sqlite, [
        schema.sessionSnapshots,
        schema.agentSessions,
        schema.projectDataSessionLocations,

        schema.workspaces,
        schema.nodes,
      ]);
      sqlite
        .prepare(
          `INSERT INTO session_snapshots
             (id, workspace_id, node_id, project_id, user_id, chat_session_id,
              agent_session_id, runtime, status, degradation, manifest_r2_key,
              manifest_json, snapshot_generation, expires_at, sleep_status,
              sleeping_at, recovery_attempts, updated_at)
           VALUES ('snapshot-exhaust', 'workspace-1', 'node-1', 'project-1', 'user-1',
              'chat-exhaust', 'agent-1', 'vm', 'available', 'none',
              'snapshots/chat-exhaust/manifest.json', '{"status":"available"}',
              'generation-final', '2026-09-01T00:00:00.000Z', 'sleeping',
              '2026-08-15T00:00:00.000Z', 0, '2026-08-15T00:00:00.000Z')`
        )
        .run();
      const testEnv = env({ DATABASE: createSqliteD1(sqlite) });
      const db = drizzle(testEnv.DATABASE, { schema });

      for (let attempt = 1; attempt <= 3; attempt++) {
        const claimResult = await claimSessionSnapshotRecovery(db, testEnv, {
          chatSessionId: 'chat-exhaust',
          userId: 'user-1',
          taskId: `fail-${attempt}`,
          now: new Date(`2026-08-15T0${attempt}:00:00.000Z`),
        });
        expect(claimResult, `attempt ${attempt} claim`).toEqual({
          status: 'claimed',
          taskId: `fail-${attempt}`,
        });

        await failSessionSnapshotRecovery(
          db,
          testEnv,
          'chat-exhaust',
          `fail-${attempt}`,
          `Wake failed attempt ${attempt}`
        );
      }

      const afterFailures = sqlite
        .prepare(`SELECT recovery_attempts FROM session_snapshots WHERE id = 'snapshot-exhaust'`)
        .get() as { recovery_attempts: number };
      expect(afterFailures.recovery_attempts).toBe(3);

      const fourthClaim = await claimSessionSnapshotRecovery(db, testEnv, {
        chatSessionId: 'chat-exhaust',
        userId: 'user-1',
        taskId: 'fail-4',
        now: new Date('2026-08-15T04:00:00.000Z'),
      });
      expect(fourthClaim).toEqual({
        status: 'unavailable',
        reason: 'recovery_attempts_exhausted',
      });
    } finally {
      sqlite.close();
    }
  });

  it('re-sleep resets recovery_attempts so a fresh cycle starts clean', async () => {
    const sqlite = new Database(':memory:');
    try {
      createSchemaTables(sqlite, [
        schema.sessionSnapshots,
        schema.agentSessions,
        schema.workspaces,
        schema.nodes,
      ]);
      sqlite
        .prepare(
          `INSERT INTO session_snapshots
             (id, workspace_id, node_id, project_id, user_id, chat_session_id,
              agent_session_id, runtime, status, degradation, manifest_r2_key,
              manifest_json, snapshot_generation, expires_at, sleep_status,
              recovery_attempts, recovery_status, updated_at)
           VALUES ('snapshot-resleep', 'workspace-1', 'node-1', 'project-1', 'user-1',
              'chat-resleep', 'agent-1', 'vm', 'available', 'none',
              'snapshots/chat-resleep/manifest.json', '{"status":"available"}',
              'generation-final', '2026-09-01T00:00:00.000Z', NULL,
              2, 'restored', '2026-08-15T00:00:00.000Z')`
        )
        .run();
      const testEnv = env({ DATABASE: createSqliteD1(sqlite) });
      const db = drizzle(testEnv.DATABASE, { schema });

      await markSessionSnapshotSleeping(
        db,
        testEnv,
        'chat-resleep',
        new Date('2026-08-15T01:00:00.000Z')
      );

      const row = sqlite
        .prepare(
          `SELECT recovery_attempts, recovery_status, sleep_status
             FROM session_snapshots WHERE id = 'snapshot-resleep'`
        )
        .get() as {
        recovery_attempts: number;
        recovery_status: string | null;
        sleep_status: string;
      };
      expect(row.recovery_attempts).toBe(0);
      expect(row.recovery_status).toBeNull();
      expect(row.sleep_status).toBe('sleeping');
    } finally {
      sqlite.close();
    }
  });
});
