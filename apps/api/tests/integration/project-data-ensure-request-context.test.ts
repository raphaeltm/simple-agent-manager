/** The vitest Workers pool forces no_handle_cross_request_promise_resolution.
 * Use Wrangler's local workerd to exercise the deployed request-lifetime contract.
 */
import { resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';

let worker: TestHarness;
beforeAll(async () => {
  // The dev server watches dependencies and can reload the isolate between
  // abandon/release, erasing the fixture's attempt map. The supported test
  // harness disables watching and still runs separate real workerd requests.
  worker = createTestHarness({
    workers: [{ configPath: resolve('tests/fixtures/project-data-ensure-context.wrangler.json') }],
  });
  await worker.listen();
}, 60_000);
afterAll(async () => {
  await worker?.close();
});

describe('ProjectData initialization across ended HTTP requests', () => {
  it('creates and persists a session after another request abandons its first ensure', async () => {
    const projectId = `request-context-${crypto.randomUUID()}`;
    const url = (step: string) =>
      `http://test/__test/project-data-ensure-context/${step}?projectId=${projectId}`;
    const request = async (operation: string) => {
      const response = await worker.fetch(url(operation));
      const body = await response.text();
      expect(response.status, `${operation}: ${body}`).toBe(200);
      return JSON.parse(body);
    };
    expect(await request('abandon')).toEqual({
      abandoned: true,
      ensureCalls: 1,
    });
    // Separate real Workers invocations: resolving the old promise drops its continuation.
    expect(await request('release')).toEqual({
      released: true,
      ensureCalls: 1,
    });
    const result = await request('create');
    expect(result).toMatchObject({ persisted: true, ensureCalls: 2, createCalls: 1 });
    // Completed initialization is still cached, and a second durable session is created.
    const warmResult = await request('create');
    expect(warmResult).toMatchObject({ persisted: true, ensureCalls: 2, createCalls: 2 });
    expect(warmResult.sessionId).not.toBe(result.sessionId);
    // Real workerd RPCs share CPU with the full native shard; the fixture still
    // rejects a stranded initialization within its independent one-second deadline.
  }, 20_000);
});
