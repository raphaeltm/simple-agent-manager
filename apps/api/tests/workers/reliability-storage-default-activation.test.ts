/**
 * Migration 0288 publishes the reliability storage activation on every installation, so the
 * atomic SAM tool request counter and the Durable Object boot log need no manual workflow.
 *
 * These tests reach the switch the way an installation does: the record comes from the real
 * migration chain (applied by tests/workers/setup-d1-migrations.ts exactly as a deploy applies
 * it), or from re-running the real 0288 statements on a database in a given state. No test
 * writes the activation record itself except the "already activated" fixture, which stands for
 * a record published by hand before this migration existed.
 */
import { env } from 'cloudflare:test';
import { afterEach, describe, expect, inject, it, vi } from 'vitest';

import type { Env } from '../../src/env';
import { checkMcpRateLimit } from '../../src/routes/mcp/_helpers';
import { appendBootLog, getBootLogs } from '../../src/services/boot-log';
import {
  readStorageActivation,
  RELIABILITY_STORAGE_ACTIVATION_KEY,
} from '../../src/services/reliability-storage';

const api = env as unknown as Env;

interface D1Migration {
  name: string;
  queries: string[];
}

const migrations = JSON.parse(inject<string>('D1_MIGRATIONS_JSON')) as D1Migration[];

function migration(namePart: string): D1Migration {
  const found = migrations.find((item) => item.name.includes(namePart));
  if (!found) throw new Error(`Migration ${namePart} not found`);
  return found;
}

const DEFAULT_ACTIVATION = migration('0288_reliability_storage_activation_default');
const IMMUTABILITY_GUARDS = migration('0197_reliability_storage_activation');

/** Production's record, published by hand on 2026-10-17 (read-only check, 2026-12-29). */
const HAND_PUBLISHED =
  '{"publishedAt":1792253144,"rateCutoverAt":1792253700,"bootLogCutoverAt":1792253700,"windowSeconds":60}';

/** Runs the real 0288 statements, as the migration phase of an update does. */
async function applyDefaultActivation(): Promise<void> {
  await api.DATABASE.batch(DEFAULT_ACTIVATION.queries.map((sql) => api.DATABASE.prepare(sql)));
}

/**
 * Puts the database in the state of an installation with no record (or, with `value`, one
 * activated by hand), then restores migration 0197's immutability triggers exactly.
 */
async function resetActivation(value?: string): Promise<void> {
  await api.DATABASE.batch([
    ...['no_update', 'no_delete', 'no_replace'].map((suffix) =>
      api.DATABASE.prepare(`DROP TRIGGER IF EXISTS reliability_activation_${suffix}`)
    ),
    api.DATABASE.prepare('DELETE FROM platform_settings WHERE key = ?').bind(
      RELIABILITY_STORAGE_ACTIVATION_KEY
    ),
    ...(value
      ? [
          api.DATABASE.prepare('INSERT INTO platform_settings (key, value) VALUES (?, ?)').bind(
            RELIABILITY_STORAGE_ACTIVATION_KEY,
            value
          ),
        ]
      : []),
    ...IMMUTABILITY_GUARDS.queries.map((sql) => api.DATABASE.prepare(sql)),
  ]);
}

async function storedRows(): Promise<{ value: string; updated_at: string }[]> {
  const { results } = await api.DATABASE.prepare(
    'SELECT value, updated_at FROM platform_settings WHERE key = ?'
  )
    .bind(RELIABILITY_STORAGE_ACTIVATION_KEY)
    .all<{ value: string; updated_at: string }>();
  return results;
}

/** Freezes the Worker clock at `seconds` (the rate window is pinned from Date.now). */
function clockAt(seconds: number) {
  return vi.spyOn(Date, 'now').mockReturnValue(seconds * 1000);
}

function rateKey(identity: string, windowStart: number): string {
  return `ratelimit:mcp:${identity}:${windowStart}`;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('reliability storage activation by default (migration 0288)', () => {
  it('a fresh installation is activated by its migrations, on the window the Worker runs', async () => {
    const before = Math.floor(Date.now() / 1000);
    const record = await readStorageActivation(api.DATABASE);
    expect(record).not.toBeNull();
    const { publishedAt, rateCutoverAt, bootLogCutoverAt, windowSeconds } = record!;
    expect(publishedAt).toBeLessThanOrEqual(before);
    expect(bootLogCutoverAt).toBe(rateCutoverAt);
    expect(rateCutoverAt % windowSeconds).toBe(0);
    // The second window boundary after publication: strictly future, at most two windows away.
    expect(rateCutoverAt).toBeGreaterThan(publishedAt + windowSeconds);
    expect(rateCutoverAt).toBeLessThanOrEqual(publishedAt + 2 * windowSeconds);

    // The record's window must equal the Worker's effective default, or every call fails closed
    // with "MCP rate window differs from shared activation". Default env: no window override.
    expect(api.MCP_RATE_LIMIT_WINDOW_SECONDS).toBeUndefined();
    const identity = crypto.randomUUID();
    clockAt(rateCutoverAt + 1);
    await expect(checkMcpRateLimit(api.KV, identity, api)).resolves.toMatchObject({
      allowed: true,
    });
    // The Durable Object counted it: the KV counter for that window was never written.
    expect(await api.KV.get(rateKey(identity, rateCutoverAt))).toBeNull();
  });

  it('an installation that was never activated moves over at its next update', async () => {
    await resetActivation();
    expect(await readStorageActivation(api.DATABASE)).toBeNull();

    // An old Worker serving before the update counts in KV.
    const identity = crypto.randomUUID();
    const preUpdate = Math.floor(Date.now() / 1000);
    const preWindow = Math.floor(preUpdate / 60) * 60;
    clockAt(preUpdate);
    await checkMcpRateLimit(api.KV, identity, api);
    expect(await api.KV.get(rateKey(identity, preWindow), 'json')).toMatchObject({ count: 1 });
    vi.restoreAllMocks();

    await applyDefaultActivation();
    const record = await readStorageActivation(api.DATABASE);
    expect(record).not.toBeNull();
    expect(record!.rateCutoverAt).toBeGreaterThan(preUpdate);

    // The window in progress at publication stays with KV and keeps counting from where the old
    // Worker left it: no count is lost or doubled.
    expect(record!.rateCutoverAt).toBeGreaterThan(preWindow + 60);
    clockAt(preUpdate);
    await expect(checkMcpRateLimit(api.KV, identity, api)).resolves.toMatchObject({
      allowed: true,
      remaining: 118,
    });
    expect(await api.KV.get(rateKey(identity, preWindow), 'json')).toMatchObject({ count: 2 });

    // So does every window before the cutover (here the last one).
    clockAt(record!.rateCutoverAt - 1);
    const lastKvWindow = record!.rateCutoverAt - 60;
    const lastKv = await checkMcpRateLimit(api.KV, identity, api);
    expect(lastKv).toMatchObject({ allowed: true, resetAt: record!.rateCutoverAt });
    expect(await api.KV.get(rateKey(identity, lastKvWindow), 'json')).toMatchObject({
      windowStart: lastKvWindow,
    });

    // The first window from the cutover belongs to the Durable Object only.
    clockAt(record!.rateCutoverAt);
    await expect(checkMcpRateLimit(api.KV, identity, api)).resolves.toMatchObject({
      allowed: true,
      remaining: 119,
    });
    expect(await api.KV.get(rateKey(identity, record!.rateCutoverAt))).toBeNull();
  });

  it('a burst after the cutover is counted exactly by the atomic counter, with no KV write', async () => {
    await resetActivation();
    await applyDefaultActivation();
    const record = (await readStorageActivation(api.DATABASE))!;
    const windowStart = record.rateCutoverAt + 60;
    clockAt(windowStart + 5);
    const identity = crypto.randomUUID();
    const config = { ...api, MCP_RATE_LIMIT: '30' };

    const results = await Promise.all(
      Array.from({ length: 45 }, () => checkMcpRateLimit(api.KV, identity, config))
    );

    const allowed = results.filter((result) => result.allowed);
    expect(allowed).toHaveLength(30);
    expect(new Set(allowed.map((result) => result.remaining)).size).toBe(30);
    expect(results.filter((result) => !result.allowed)).toHaveLength(15);
    expect(await api.KV.get(rateKey(identity, windowStart))).toBeNull();
  });

  it('a workspace booting across the cutover keeps its log, and later entries skip KV', async () => {
    await resetActivation();
    await applyDefaultActivation();
    const record = (await readStorageActivation(api.DATABASE))!;
    const workspace = crypto.randomUUID();
    const started = {
      step: 'clone',
      status: 'started' as const,
      message: 'Cloning',
      timestamp: '2026-12-29T00:00:00Z',
    };
    const finished = { ...started, status: 'completed' as const, message: 'Cloned' };

    // Before the cutover the bridge still writes the legacy KV log.
    clockAt(record.bootLogCutoverAt - 5);
    await appendBootLog(api.KV, workspace, started, api);
    expect(await api.KV.get(`bootlog:${workspace}`, 'json')).toEqual([started]);

    // From the cutover entries go to the Durable Object, which still shows the earlier entry.
    clockAt(record.bootLogCutoverAt + 5);
    await appendBootLog(api.KV, workspace, finished, api);
    expect(await getBootLogs(api.KV, workspace, api)).toEqual([started, finished]);
    expect(await api.KV.get(`bootlog:${workspace}`, 'json')).toEqual([started]);
  });

  it('boot logs of a workspace that starts after the cutover never touch KV', async () => {
    await resetActivation();
    await applyDefaultActivation();
    const record = (await readStorageActivation(api.DATABASE))!;
    clockAt(record.bootLogCutoverAt + 5);
    const workspace = crypto.randomUUID();
    const entry = {
      step: 'clone',
      status: 'started' as const,
      message: 'Cloning',
      timestamp: '2026-12-29T00:00:00Z',
    };

    await appendBootLog(api.KV, workspace, entry, api);

    expect(await getBootLogs(api.KV, workspace, api)).toEqual([entry]);
    expect(await api.KV.get(`bootlog:${workspace}`)).toBeNull();
  });

  it('an installation activated by hand keeps its record byte for byte', async () => {
    await resetActivation(HAND_PUBLISHED);
    const before = await storedRows();
    expect(before).toHaveLength(1);
    expect(before[0]!.value).toBe(HAND_PUBLISHED);

    await applyDefaultActivation();

    expect(await storedRows()).toEqual(before);
  });

  it('running the migration again is a no-op', async () => {
    await resetActivation();
    await applyDefaultActivation();
    const first = await storedRows();
    expect(first).toHaveLength(1);

    await applyDefaultActivation();

    expect(await storedRows()).toEqual(first);
  });
});
