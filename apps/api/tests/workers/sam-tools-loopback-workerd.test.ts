/**
 * The SAM tools forward of an Instant chat, on real workerd at the deployed compatibility date.
 * On the runtime `ctx.exports.default` is a callable stub; a unit test with a plain object could
 * not show that the forwarder refused it, and every call was refused on staging (2026-12-28).
 */
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';

import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const wranglerPackage = require.resolve('wrangler/package.json');
const wranglerBin = resolve(dirname(wranglerPackage), require(wranglerPackage).bin.wrangler);
const execute = promisify(execFile);
const root = resolve(import.meta.dirname, '../..');

let directory = '';
let runtime: Miniflare;

const call = (
  container: string,
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {}
) =>
  runtime.dispatchFetch(`http://test.local${path}?container=${container}`, {
    method: 'POST',
    ...init,
  });
const record = async (container: string, session: string, token: string) =>
  expect(
    (await call(container, '/record', { body: JSON.stringify({ session, token }) })).status
  ).toBe(204);

beforeAll(async () => {
  directory = await mkdtemp(resolve(tmpdir(), 'sam-tools-loopback-'));
  const bundle = resolve(directory, 'bundle');
  const configPath = resolve(directory, 'wrangler.json');
  // The deployed date decides whether the runtime offers `ctx.exports` at all.
  const deployed = await readFile(resolve(root, 'wrangler.toml'), 'utf8');
  const compatibilityDate = /^compatibility_date = "([^"]+)"/m.exec(deployed)?.[1];
  if (!compatibilityDate) throw new Error('wrangler.toml has no compatibility_date');
  await writeFile(
    configPath,
    JSON.stringify({
      name: 'sam-tools-loopback-test',
      main: resolve(root, 'tests/workers/support/sam-tools-loopback-native-entry.ts'),
      compatibility_date: compatibilityDate,
      compatibility_flags: ['nodejs_compat'],
      durable_objects: { bindings: [{ name: 'FORWARDER', class_name: 'SamToolsForwarder' }] },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['SamToolsForwarder'] }],
    })
  );
  await execute(
    process.execPath,
    [wranglerBin, 'deploy', '--dry-run', '--config', configPath, '--outdir', bundle],
    { cwd: root, timeout: 60_000, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } }
  );
  const entry = (await readdir(bundle)).find((name) => name.endsWith('.js'));
  if (!entry) throw new Error('wrangler produced no bundle');
  runtime = new Miniflare(
    convertV4MiniflareOptions({
      modulesRoot: bundle,
      modules: [{ type: 'ESModule', path: resolve(bundle, entry) }],
      compatibilityDate,
      compatibilityFlags: ['nodejs_compat'],
      durableObjects: { FORWARDER: { className: 'SamToolsForwarder', useSQLite: true } },
    })
  );
}, 120_000);

afterAll(async () => {
  await runtime?.dispose();
  if (directory) await rm(directory, { recursive: true, force: true });
});

describe('SAM tools forward through the runtime’s own loopback binding', () => {
  it('reaches the Worker’s default handler with this session’s token and only allowed headers', async () => {
    await record('owner', 'SESSIONA', 'token-a');
    const response = await call('owner', '/s/SESSIONA/mcp', {
      headers: {
        'content-type': 'application/json',
        'mcp-session-id': 'mcp-1',
        authorization: 'Bearer from-the-container',
        cookie: 'session=from-the-container',
        'cf-connecting-ip': '203.0.113.9',
        'x-forwarded-for': '203.0.113.9',
        'x-forwarded-host': 'evil.example',
      },
      body: '{"id":1}',
    });

    expect(response.headers.get('x-test-outcome')).toBe('forwarded');
    expect(response.status).toBe(200);
    const seen = (await response.json()) as {
      url: string;
      method: string;
      headers: Record<string, string>;
      body: string;
    };
    expect(seen).toMatchObject({
      url: 'https://api.example.test/mcp',
      method: 'POST',
      body: '{"id":1}',
    });
    expect(seen.headers).toMatchObject({
      authorization: 'Bearer token-a',
      'content-type': 'application/json',
      'mcp-session-id': 'mcp-1',
    });
    expect(JSON.stringify(seen.headers)).not.toMatch(/from-the-container|203\.0\.113\.9|evil/);
  });

  it('refuses another container’s session, while its owner is served', async () => {
    await record('attacker', 'SESSIONX', 'token-x');
    await record('victim', 'SESSIONV', 'token-v');

    const attack = await call('attacker', '/s/SESSIONV/mcp');
    expect(attack.status).toBe(404);
    expect(attack.headers.get('x-test-outcome')).toBe('foreign_session');

    const owner = await call('victim', '/s/SESSIONV/mcp');
    expect(owner.headers.get('x-test-outcome')).toBe('forwarded');
    expect(await owner.json()).toMatchObject({ headers: { authorization: 'Bearer token-v' } });
  });
});

// Just after a deploy a running container's object still runs the earlier Worker version.
it('recognises the runtime’s own error for an object from before the internal address', async () => {
  expect(await (await call('older', '/older')).json()).toEqual({
    missing: true,
    otherFailure: false,
  });
});
