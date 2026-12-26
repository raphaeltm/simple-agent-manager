/**
 * Vertical tests for the 2026-12-10 sleep-failure fixes, on a real SQL engine:
 * - the VM agent's lifecycle-timings callback stores a `degraded` capture and a `checkpoint`
 *   as such (they were all recorded as successful `sleep`s), without any signed URL;
 * - manifests stored with presigned R2 URLs before the guard are scrubbed in D1 and R2.
 */
import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import contract from '../../../../tests/fixtures/session-snapshot-agent-contract-v1.json';
import * as schema from '../../src/db/schema';
import type { Env } from '../../src/env';
import { parseWithSchema } from '../../src/lib/runtime-validation';
import { workspacesRoutes } from '../../src/routes/workspaces';
import { SessionSnapshotManifestSchema } from '../../src/routes/workspaces/session-snapshot-manifest';
import { importantLeftOutFiles } from '../../src/services/session-sleep-question';
import {
  sanitizeSessionSnapshotManifest,
  scrubStoredManifestJson,
  scrubStoredSessionSnapshotManifests,
  SESSION_SNAPSHOT_MANIFEST_SCRUB_DONE_KV_KEY,
} from '../../src/services/session-snapshot-manifest-hygiene';
import { applySqliteMigration, createSchemaTables, createSqliteD1 } from '../helpers/sqlite-d1';
import { createRouteTestApp } from '../unit/routes/route-test-app';

const mocks = vi.hoisted(() => ({ verifyCallbackToken: vi.fn() }));
vi.mock('../../src/services/jwt', () => ({
  verifyCallbackToken: mocks.verifyCallbackToken,
  signCallbackToken: vi.fn(),
  signCurrentWorkspaceCallbackToken: vi.fn(),
}));

const SECRET = 'deadbeefcafef00dsignature';
const SIGNED_URL =
  'https://acct.r2.cloudflarestorage.com/sam-prod-assets/session-snapshots/chat-1/gen/home.tar' +
  `?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=abbbaadf06e8684c%2F20261209%2Fauto%2Fs3&X-Amz-Signature=${SECRET}`;

let main: Database.Database;
let env: Env;

function insert(table: string, row: Record<string, unknown>) {
  const keys = Object.keys(row);
  main
    .prepare(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`)
    .run(...Object.values(row));
}

function fakeKv() {
  const values = new Map<string, string>();
  return {
    values,
    get: vi.fn(async (key: string) => values.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      values.set(key, value);
    }),
  };
}

function fakeR2() {
  const objects = new Map<string, string>();
  return {
    objects,
    head: vi.fn(async (key: string) => (objects.has(key) ? { key } : null)),
    put: vi.fn(async (key: string, value: string) => {
      objects.set(key, value);
    }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  main = new Database(':memory:');
  createSchemaTables(main, [
    schema.nodes,
    schema.workspaces,
    schema.sessionSnapshots,
    schema.sessionSnapshotTraces,
    schema.tasks,
    schema.agentProfiles,
  ]);
  applySqliteMigration(
    main,
    new URL('../../src/db/migrations/0250_lifecycle_phase_timings.sql', import.meta.url)
  );
  insert('nodes', { id: 'node-1', user_id: 'u', name: 'n', status: 'running' });
  insert('workspaces', {
    id: 'ws-1',
    node_id: 'node-1',
    project_id: 'p',
    user_id: 'u',
    chat_session_id: 'chat-1',
    status: 'running',
    name: 'w',
    repository: 'r',
  });
  env = { DATABASE: createSqliteD1(main), KV: fakeKv() } as unknown as Env;
  mocks.verifyCallbackToken.mockResolvedValue({
    workspace: 'ws-1',
    type: 'callback',
    scope: 'workspace',
  });
});

async function postTimings(body: Record<string, unknown>) {
  const app = createRouteTestApp('/api/workspaces', workspacesRoutes);
  return app.request(
    '/api/workspaces/ws-1/lifecycle-timings',
    {
      method: 'POST',
      headers: { Authorization: 'Bearer callback-token', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    env
  );
}

describe('VM agent contract fixture (tests/fixtures/session-snapshot-agent-contract-v1.json)', () => {
  it.each([
    'completeManifestWithOmittedEntries',
    'completeManifestWithCompressedHome',
    'completeManifestWithImportantFiles',
  ] as const)('%s parses through the real schema unchanged', (name) => {
    const parsed = parseWithSchema(
      SessionSnapshotManifestSchema,
      contract[name],
      'contract manifest'
    );
    expect(parsed).toEqual(contract[name]);
  });

  it('names only the files the agent marked important, after they are stored', () => {
    const manifest = parseWithSchema(
      SessionSnapshotManifestSchema,
      contract.completeManifestWithImportantFiles,
      'contract manifest'
    );
    expect(
      importantLeftOutFiles(JSON.stringify(sanitizeSessionSnapshotManifest(manifest)), 'chat-1')
    ).toEqual([{ path: '/workspaces/repo/model.bin', sizeBytes: 314572800 }]);
  });

  it('stores no signed URL that a download was named after', () => {
    // `wget` without -O names the file after the last part of the URL, query included.
    const path = `/workspaces/repo/model.bin?X-Amz-Credential=AKIDEXAMPLE&X-Amz-Signature=${'a'.repeat(64)}`;
    const stored = sanitizeSessionSnapshotManifest({
      ...parseWithSchema(
        SessionSnapshotManifestSchema,
        contract.completeManifestWithImportantFiles,
        'contract manifest'
      ),
      skipped: [{ path, reason: 'entry exceeds size threshold' }],
      omitted: [{ path, kind: 'socket' }],
      leftOut: [{ path, reason: 'did not fit in the save', important: true }],
    });
    expect(JSON.stringify(stored)).not.toMatch(/AKIDEXAMPLE|aaaa/);
    for (const entries of [stored.skipped, stored.omitted, stored.leftOut]) {
      expect(entries?.[0]?.path).toMatch(/^\/workspaces\/repo\/model\.bin/);
    }
  });

  it('answers no files, and says so in the log, when the stored manifest cannot be read', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(importantLeftOutFiles('{not json', 'chat-1')).toEqual([]);
    expect(warn.mock.calls.flat().map(String).join()).toContain('chat-1');
    warn.mockRestore();
  });

  it('refuses a HOME compression SAM never offered, which no agent could restore', () => {
    const manifest = structuredClone(contract.completeManifestWithCompressedHome);
    manifest.artifacts.home.compression = 'brotli';
    expect(() =>
      parseWithSchema(SessionSnapshotManifestSchema, manifest, 'contract manifest')
    ).toThrow();
  });

  it('the agent degraded checkpoint trace is stored as a degraded checkpoint', async () => {
    const res = await postTimings(contract.degradedCheckpointTrace);
    expect(res.status).toBe(200);
    expect(
      main.prepare('SELECT operation, outcome, failed_phase FROM session_snapshot_traces').all()
    ).toEqual([{ operation: 'checkpoint', outcome: 'degraded', failed_phase: 'home_upload' }]);
  });
});

describe('VM agent lifecycle-timings callback', () => {
  it('stores a degraded checkpoint as degraded, with its failed phase and no signed URL', async () => {
    const res = await postTimings({
      operation: 'checkpoint',
      outcome: 'degraded',
      chatSessionId: 'chat-1',
      phases: [
        { phase: 'home_capture', durationMs: 500 },
        { phase: 'home_upload', durationMs: 120000 },
      ],
      failedPhase: 'home_upload',
      // An older agent's tail could still quote the URL; the control plane strips it too.
      errorTail: `snapshot degraded (home-skipped): $HOME: Put "${SIGNED_URL}": net/http: timeout awaiting response headers`,
    });
    expect(res.status).toBe(200);

    const traces = main.prepare('SELECT * FROM session_snapshot_traces').all() as Array<
      Record<string, unknown>
    >;
    expect(traces).toHaveLength(1);
    expect(traces[0]).toMatchObject({
      chat_session_id: 'chat-1',
      operation: 'checkpoint',
      outcome: 'degraded',
      failed_phase: 'home_upload',
    });
    const tail = String(traces[0]?.error_tail);
    expect(tail).toContain('timeout awaiting response headers');
    expect(tail).toContain('/home.tar?[REDACTED]');
    expect(tail).not.toContain(SECRET);
    expect(tail).not.toContain('X-Amz-Credential');

    // Phase statistics only count captures that achieved their goal.
    const phaseRows = main
      .prepare('SELECT operation, outcome FROM lifecycle_phase_timings ORDER BY phase')
      .all();
    expect(phaseRows).toEqual([
      { operation: 'checkpoint', outcome: 'error' },
      { operation: 'checkpoint', outcome: 'error' },
    ]);
  });

  it('still stores an old agent summary (sleep, no outcome) as a successful sleep', async () => {
    const res = await postTimings({
      operation: 'sleep',
      phases: [{ phase: 'prepare', durationMs: 800 }],
    });
    expect(res.status).toBe(200);
    expect(
      main.prepare('SELECT operation, outcome, error_tail FROM session_snapshot_traces').all()
    ).toEqual([{ operation: 'sleep', outcome: 'success', error_tail: null }]);
  });
});

describe('stored manifest scrub', () => {
  function manifestWith(reason: string) {
    return JSON.stringify({
      version: 1,
      chatSessionId: 'chat-1',
      workspaceId: 'ws-1',
      status: 'degraded',
      degradation: 'home-skipped',
      skipped: [{ path: '$HOME', reason }],
      artifacts: { wip: { sizeBytes: 3, sha256: 'a'.repeat(64) } },
      createdAt: '2026-12-09T20:05:34Z',
    });
  }

  function insertSnapshot(chatSessionId: string, manifestJson: string) {
    insert('session_snapshots', {
      id: `snap-${chatSessionId}`,
      project_id: 'p',
      workspace_id: 'ws-1',
      user_id: 'u',
      chat_session_id: chatSessionId,
      status: 'degraded',
      degradation: 'home-skipped',
      manifest_r2_key: `prefix/${chatSessionId}/gen/manifest.json`,
      manifest_json: manifestJson,
    });
  }

  it('rewrites D1 and the R2 manifest copy, keeps hashes and paths, and leaves the candidate set', async () => {
    const r2 = fakeR2();
    env = { ...env, R2: r2 } as unknown as Env;
    const leaked = manifestWith(`Put "${SIGNED_URL}": net/http: timeout awaiting response headers`);
    insertSnapshot('chat-1', leaked);
    r2.objects.set('prefix/chat-1/gen/manifest.json', leaked);
    // Owner-path control: a clean manifest is never selected or rewritten.
    const clean = manifestWith('entry exceeds size threshold');
    insertSnapshot('chat-2', clean);

    const first = await scrubStoredSessionSnapshotManifests(env);
    expect(first).toMatchObject({ candidates: 1, scrubbed: 1, raced: 0, failed: 0 });

    const stored = main
      .prepare('SELECT chat_session_id, manifest_json FROM session_snapshots ORDER BY 1')
      .all() as Array<{ chat_session_id: string; manifest_json: string }>;
    const scrubbed = stored[0]?.manifest_json ?? '';
    expect(scrubbed).not.toContain(SECRET);
    expect(scrubbed).not.toMatch(/X-Amz-/i);
    expect(JSON.parse(scrubbed).skipped[0].reason).toBe(
      'Put "https://acct.r2.cloudflarestorage.com/sam-prod-assets/session-snapshots/chat-1/gen/home.tar?[REDACTED]": net/http: timeout awaiting response headers'
    );
    expect(JSON.parse(scrubbed).artifacts.wip.sha256).toBe('a'.repeat(64));
    expect(stored[1]?.manifest_json).toBe(clean);
    expect(r2.objects.get('prefix/chat-1/gen/manifest.json')).toBe(scrubbed);
    expect(r2.put).toHaveBeenCalledTimes(1);

    // The scrubbed row no longer matches: the next run finds nothing and records that, and
    // every run after it is a single KV read (no table scan).
    const second = await scrubStoredSessionSnapshotManifests(env);
    expect(second).toMatchObject({ done: true, candidates: 0, scrubbed: 0, failed: 0 });
    expect(r2.put).toHaveBeenCalledTimes(1);
    const kv = (env as unknown as { KV: ReturnType<typeof fakeKv> }).KV;
    expect(kv.values.has(SESSION_SNAPSHOT_MANIFEST_SCRUB_DONE_KV_KEY)).toBe(true);
    // The record expires, so a future regression that stores a signed URL is found again.
    expect(kv.put).toHaveBeenCalledWith(
      SESSION_SNAPSHOT_MANIFEST_SCRUB_DONE_KV_KEY,
      expect.any(String),
      {
        expirationTtl: 30 * 24 * 60 * 60,
      }
    );
    const prepare = vi.spyOn(env.DATABASE, 'prepare');
    await expect(scrubStoredSessionSnapshotManifests(env)).resolves.toMatchObject({ done: true });
    expect(prepare).not.toHaveBeenCalled();
  });

  it('always makes progress on rows whose signed parameters have no URL scheme', async () => {
    const r2 = fakeR2();
    env = { ...env, R2: r2 } as unknown as Env;
    // 30 scheme-less rows (more than one batch) ahead of nothing else: each run must shrink
    // the set, never re-select an unchanged row.
    for (let index = 0; index < 30; index++) {
      insertSnapshot(
        `chat-${String(index).padStart(2, '0')}`,
        manifestWith(`PUT /bucket/k?X-Amz-Credential=AKID&amp;X-Amz-Signature=${SECRET} 403`)
      );
    }
    insertSnapshot(
      'chat-zz',
      manifestWith(`GET https://box.example/api/box-objects?token=${SECRET}`)
    );
    const first = await scrubStoredSessionSnapshotManifests(env);
    expect(first).toMatchObject({ candidates: 25, scrubbed: 25, failed: 0 });
    const second = await scrubStoredSessionSnapshotManifests(env);
    expect(second).toMatchObject({ candidates: 6, scrubbed: 6, failed: 0 });
    const third = await scrubStoredSessionSnapshotManifests(env);
    expect(third).toMatchObject({ done: true, candidates: 0 });
    for (const row of main.prepare('SELECT manifest_json FROM session_snapshots').all() as Array<{
      manifest_json: string;
    }>) {
      expect(row.manifest_json).not.toContain(SECRET);
      expect(() => JSON.parse(row.manifest_json)).not.toThrow();
    }
  });

  it('counts a lost compare-and-set as raced and leaves the newer manifest alone', async () => {
    const r2 = fakeR2();
    env = { ...env, R2: r2 } as unknown as Env;
    insertSnapshot('chat-1', manifestWith(`Put "${SIGNED_URL}": EOF`));
    const newer = manifestWith('entry exceeds size threshold');
    // A concurrent completion replaces the manifest between the scrub's read and its write.
    const realPrepare = env.DATABASE.prepare.bind(env.DATABASE);
    vi.spyOn(env.DATABASE, 'prepare').mockImplementation((sql: string) => {
      if (sql.trimStart().startsWith('UPDATE session_snapshots')) {
        main.prepare('UPDATE session_snapshots SET manifest_json = ?').run(newer);
      }
      return realPrepare(sql);
    });
    await expect(scrubStoredSessionSnapshotManifests(env)).resolves.toMatchObject({
      candidates: 1,
      scrubbed: 0,
      raced: 1,
    });
    expect(
      (
        main.prepare('SELECT manifest_json FROM session_snapshots').get() as {
          manifest_json: string;
        }
      ).manifest_json
    ).toBe(newer);
  });

  it('does not recreate an R2 manifest that no longer exists', async () => {
    const r2 = fakeR2();
    env = { ...env, R2: r2 } as unknown as Env;
    insertSnapshot('chat-1', manifestWith(`Put "${SIGNED_URL}": EOF`));
    await expect(scrubStoredSessionSnapshotManifests(env)).resolves.toMatchObject({
      candidates: 1,
      scrubbed: 1,
      failed: 0,
    });
    expect(r2.put).not.toHaveBeenCalled();
  });

  it('keeps an unparseable manifest valid-shaped and still removes the signature', () => {
    const raw = `{"skipped":[{"reason":"Put \\"${SIGNED_URL}\\": EOF"}],`;
    const scrubbed = scrubStoredManifestJson(raw);
    expect(scrubbed).not.toContain(SECRET);
    expect(scrubbed).toContain('/home.tar?[REDACTED]\\"');
  });
});
