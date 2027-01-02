import assert from 'node:assert/strict';
import { test } from 'node:test';

import { run } from './disposable-node-reboot.mjs';

const plan = {
  nodeId: 'node',
  workspaceId: 'workspace',
  userId: 'owner',
  incarnation: 'incarnation',
  instanceId: '1234',
  providerScope: 'test-project',
  location: 'us-central1-a',
  installationId: 'a'.repeat(32),
  environment: 'staging',
  expiresAt: 100000,
  deadlineSeconds: 30,
  disposable: true,
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
function fixture(results) {
  let now = 0;
  const calls = [],
    output = [];
  return {
    calls,
    output,
    deps: {
      env: { SAM_OIDC_TOKEN: 'sensitive-token' },
      read: async () => JSON.stringify(plan),
      out: (value) => output.push(value),
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      fetch: async (url, init) => {
        calls.push({ url, method: init.method ?? 'GET' });
        if (url.includes('workload-identity-login'))
          return json({ sessionCookie: 'sensitive-cookie' });
        if (init.method === 'POST')
          return json({ dispatch: 'accepted', deadlineAt: new Date(30_000).toISOString() }, 202);
        const result = results.shift();
        return json(result ?? { recovery: 'unproven', provider: { state: 'pending' } });
      },
    },
  };
}
const argv = ['run', 'staging2', '--plan', 'plan.json'];
test('real caller sends once, polls pending, then reports recovery without exposing auth', async () => {
  const f = fixture([
    { recovery: 'unproven', provider: { state: 'pending' } },
    { recovery: 'recovered', provider: { state: 'complete' } },
  ]);
  assert.equal(await run(argv, f.deps), 0);
  assert.equal(f.calls.filter((x) => x.method === 'POST' && !x.url.includes('login')).length, 1);
  assert.equal(f.calls.filter((x) => x.method === 'GET').length, 2);
  assert.doesNotMatch(f.output.join('\n'), /sensitive-/);
});
for (const state of ['failed', 'pending'])
  test(`real caller handles ${state} without another reset`, async () => {
    const f = fixture(
      state === 'failed' ? [{ provider: { state: 'failed' }, recovery: 'unproven' }] : []
    );
    assert.equal(await run(argv, f.deps), 1);
    assert.equal(f.calls.filter((x) => x.method === 'POST' && !x.url.includes('login')).length, 1);
  });
test('lost POST response has no blind retry', async () => {
  const f = fixture([]),
    send = f.deps.fetch;
  f.deps.fetch = async (url, init) => {
    if (init.method === 'POST' && !url.includes('login')) throw new Error('lost');
    return send(url, init);
  };
  await assert.rejects(run(argv, f.deps), /lost/);
  assert.equal(f.calls.filter((x) => x.method === 'GET').length, 0);
});
test('production and ambiguous invocations refuse before sign-in or mutation', async () => {
  for (const args of [
    ['run', 'production', '--plan', 'plan.json'],
    ['run', 'staging2'],
  ]) {
    const f = fixture([]);
    await assert.rejects(run(args, f.deps));
    assert.equal(f.calls.length, 0);
  }
});
test('HTTP refusal is surfaced without polling or fallback', async () => {
  const f = fixture([]),
    send = f.deps.fetch;
  f.deps.fetch = async (url, init) => (url.includes('login') ? send(url, init) : json({}, 403));
  await assert.rejects(run(argv, f.deps), /refused.*403/);
  assert.equal(f.calls.filter((x) => x.method === 'GET').length, 0);
});

test('inspection timeout then 503 then unproven can recover with exactly one POST', async () => {
  const f = fixture([
    { recovery: 'unproven' },
    { recovery: 'recovered', provider: { state: 'complete' } },
  ]);
  const send = f.deps.fetch;
  let reads = 0;
  f.deps.fetch = async (url, init) => {
    if (!init.method && ++reads === 1) throw new DOMException('synthetic timeout', 'TimeoutError');
    if (!init.method && reads === 2) return json({}, 503);
    return send(url, init);
  };
  // Four polls need more than the default three 10s intervals in this 30s plan.
  assert.equal(await run([...argv, '--poll-ms', '1000'], f.deps), 0);
  assert.equal(f.calls.filter((x) => x.method === 'POST' && !x.url.includes('login')).length, 1);
  assert.equal(reads, 4);
});

test('a late recovered inspection cannot pass the caller deadline', async () => {
  const f = fixture([{ recovery: 'recovered', provider: { state: 'complete' } }]);
  const send = f.deps.fetch;
  let current = 0;
  f.deps.now = () => current;
  f.deps.fetch = async (url, init) => {
    const response = await send(url, init);
    if (!init.method) current = 30_001;
    return response;
  };
  assert.equal(await run(argv, f.deps), 1);
  assert.match(f.output.at(-1), /timed_out/);
});
