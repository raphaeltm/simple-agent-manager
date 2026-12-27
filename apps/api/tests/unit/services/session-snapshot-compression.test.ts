import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Env } from '../../../src/env';
import { updateAdminSettings } from '../../../src/services/admin-settings';
import { sessionSnapshotCompressionConfig } from '../../../src/services/session-snapshot-compression';
import { sanitizeSessionSnapshotManifest } from '../../../src/services/session-snapshot-manifest-hygiene';
import { createAdminSettingsEnv } from '../../helpers/admin-settings-env';

const MB = 1024 * 1024;
let sqlite: Database.Database;
let env: Env;

beforeEach(() => {
  ({ sqlite, env } = createAdminSettingsEnv());
});
afterEach(() => sqlite.close());

describe('session snapshot compression config', () => {
  it('sends the registered default, then an admin edit, without a deploy', async () => {
    expect(await sessionSnapshotCompressionConfig(env)).toEqual({
      homeCompression: 'zstd',
      uncompressedMaxBytes: 2048 * MB,
    });
    await updateAdminSettings(env, {
      changes: [{ name: 'sessionSnapshots.uncompressedMaxMb', value: 512 }],
      actorUserId: 'admin',
    });
    expect(await sessionSnapshotCompressionConfig(env)).toEqual({
      homeCompression: 'zstd',
      uncompressedMaxBytes: 512 * MB,
    });
  });

  it('still lets a session sleep and wake when the setting cannot be read', async () => {
    expect(await sessionSnapshotCompressionConfig({ DATABASE: {} } as unknown as Env)).toEqual({
      homeCompression: 'zstd',
      uncompressedMaxBytes: 2048 * MB,
    });
  });
});

describe('left-out files in a stored manifest', () => {
  it('drops signed URL queries and keeps the rest', () => {
    const manifest = sanitizeSessionSnapshotManifest({
      version: 1,
      chatSessionId: 'chat-1',
      workspaceId: 'ws-1',
      status: 'available',
      degradation: 'none',
      skipped: [],
      leftOut: [
        {
          path: '~/https://r2.example/home.tar?X-Amz-Signature=secret',
          reason: 'could not be read',
          sizeBytes: 7,
          files: 1,
        },
      ],
      leftOutCount: 1,
      artifacts: {},
      createdAt: '2026-12-25T00:00:00Z',
    });
    expect(JSON.stringify(manifest)).not.toContain('secret');
    expect(manifest.leftOut?.[0]).toMatchObject({
      reason: 'could not be read',
      sizeBytes: 7,
      files: 1,
    });
    expect(manifest.leftOut?.[0]?.path).toContain('home.tar');
  });
});
