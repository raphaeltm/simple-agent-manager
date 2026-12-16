import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startBrowseRuntime } from '../support/repo-browse-memory/runtime';

let runtime: Awaited<ReturnType<typeof startBrowseRuntime>>;
const routes = ['tree?ref=main', 'compare?base=main&head=head'];

beforeAll(async () => {
  // Give the external Git fixture time on loaded CI hosts; this suite isolates byte guards.
  // Dedicated real-route deadline cases below use a 500ms budget.
  runtime = await startBrowseRuntime({ ARTIFACTS_BROWSE_TIMEOUT_MS: '60000' });
  await runtime.fixture('normal', 1);
  await runtime.fixture('near-limit', 2, false, 900 * 1024);
  await runtime.fixture('large', 48);
  await runtime.fixture('compressed', 2, true);
  await runtime.dag('dag');
  await runtime.textDiff('diff-bytes', 1, 70_000);
  await runtime.textDiff('diff-edits', 1000, 1);
}, 120_000);
afterAll(async () => {
  await runtime?.close();
});

describe('real Artifacts routes in workerd', () => {
  it.each(routes)('returns full normal results: %s', async (path) => {
    runtime.select('normal');
    const result = await runtime.measure(path);
    expect(result.status).toBe(200);
    expect(result.body.truncated).toBe(false);
    if (path.startsWith('tree'))
      expect(result.body.entries.map((entry: { path: string }) => entry.path).sort()).toEqual([
        'blob0',
        'readme.txt',
      ]);
    else {
      expect(result.body.files).toHaveLength(1);
      expect(result.body.files[0]).toMatchObject({
        path: 'readme.txt',
        additions: 1,
        deletions: 1,
      });
      expect(result.body.files[0].patch).toContain('+after');
    }
  });

  it.each(routes)('returns full results near the transfer limit: %s', async (path) => {
    runtime.select('near-limit');
    const result = await runtime.measure(path);
    expect(result.status).toBe(200);
    expect(result.body.truncated).toBe(false);
    if (path.startsWith('compare')) expect(result.wireBytes).toBeGreaterThan(3.5 * 1024 * 1024);
    expect(result.peak).toBeLessThan(80 * 1024 * 1024);
    console.info('browse near-limit memory', {
      route: path.split('?')[0],
      ms: result.ms,
      peakBytes: result.peak,
      wireBytes: result.wireBytes,
    });
  });

  it.each(routes)(
    'refuses oversized packs within the memory envelope: %s',
    async (path) => {
      runtime.select('large');
      const result = await runtime.measure(path);
      expect(result.status).toBe(413);
      expect(result.body).toMatchObject({
        error: 'REPO_BROWSE_TOO_LARGE',
        message: expect.stringContaining('workspace'),
      });
      expect(result.peak).toBeLessThan(80 * 1024 * 1024);
      expect(JSON.stringify(result.body)).not.toMatch(/fixture-only-token|https:|before|after/);
      // Safe scalar measurements only; no URLs, credentials or repository contents.
      console.info('browse memory', {
        route: path.split('?')[0],
        ms: result.ms,
        peakBytes: result.peak,
        wireBytes: result.wireBytes,
      });
    },
    90_000
  );

  it.each(routes)('refuses oversized compressed objects before indexing: %s', async (path) => {
    runtime.select('compressed');
    const result = await runtime.measure(path);
    expect(result.status).toBe(413);
    expect(result.body.error).toBe('REPO_BROWSE_TOO_LARGE');
    expect(result.wireBytes).toBeLessThan(32 * 1024);
    expect(result.peak).toBeLessThan(80 * 1024 * 1024);
  });

  it.each(routes)(
    'refuses tree-DAG path expansion despite its tiny pack: %s',
    async (path) => {
      runtime.select('dag');
      const result = await runtime.measure(path);
      expect(result.status).toBe(413);
      expect(result.body.error).toBe('REPO_BROWSE_TOO_LARGE');
      expect(result.wireBytes).toBeLessThan(32 * 1024);
      expect(result.peak).toBeLessThan(80 * 1024 * 1024);
    },
    90_000
  );

  it.each(['diff-bytes', 'diff-edits'])(
    'refuses expensive diffs explicitly: %s',
    async (fixture) => {
      runtime.select(fixture);
      const result = await runtime.measure(routes[1]!);
      expect(result.status).toBe(413);
      expect(result.body.error).toBe('REPO_BROWSE_TOO_LARGE');
      expect(result.peak).toBeLessThan(80 * 1024 * 1024);
    }
  );

  it('refuses overlap before a second request downloads a pack, and releases the lease', async () => {
    runtime.select('normal');
    let release!: () => void;
    runtime.hold(
      new Promise<void>((done) => {
        release = done;
      })
    );
    const before = runtime.requests();
    const first = runtime.fetch(routes[0]!);
    try {
      await expect.poll(() => runtime.requests()).toBeGreaterThan(before);
      const second = await runtime.fetch(routes[1]!);
      expect(second.status).toBe(429);
      expect((await second.json()).error).toBe('REPO_BROWSE_BUSY');
      expect(runtime.requests()).toBe(before + 1);
    } finally {
      runtime.hold();
      release();
    }
    expect((await first).status).toBe(200);
    expect((await runtime.fetch(routes[1]!)).status).toBe(200);
  });
});

describe('real-route metadata deadlines', () => {
  it.each(['repo', 'token'])(
    'times out stalled %s RPCs and fences late continuation',
    async (phase) => {
      const timed = await startBrowseRuntime({ ARTIFACTS_BROWSE_TIMEOUT_MS: '500' });
      try {
        await timed.fixture('normal', 0);
        const response = await timed.fetch('tree?ref=main', {
          headers: { 'x-fixture-metadata': phase },
        });
        expect(response.status).toBe(408);
        expect((await response.json()).error).toBe('REPO_BROWSE_TIMEOUT');
        expect(timed.requests()).toBe(0);
        expect((await timed.fetch('tree?ref=main')).status).toBe(200);
        const after = timed.requests();
        await new Promise((done) => setTimeout(done, 2100));
        expect(timed.requests()).toBe(after); // late RPC cannot mint a token or start Git
      } finally {
        await timed.close();
      }
    },
    30_000
  );
});
