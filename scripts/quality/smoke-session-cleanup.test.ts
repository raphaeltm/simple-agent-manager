import { spawn } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';

import { afterAll, beforeAll, expect, it } from 'vitest';

const repo = resolve(import.meta.dirname, '../..');
const cli = createRequire(join(repo, 'apps/web/package.json')).resolve('@playwright/test/cli');
const COOKIE = 'OWNED_COOKIE_CANARY';
const TOKEN = 'LOGIN_TOKEN_CANARY';
const active = new Map<string, string>([['unrelated', 'preserve']]);
const verified: string[] = [];
let sequence = 0;
let origin: string;
let cancel: (() => void) | undefined;
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString();
  res.setHeader('content-type', 'application/json');
  if (req.url?.endsWith('/token-login')) {
    const mode = JSON.parse(body).token.replace(`${TOKEN}-`, '');
    const cookie = `${COOKIE}_${++sequence}`;
    active.set(cookie, mode);
    res.setHeader(
      'set-cookie',
      `better-auth.session_token=${cookie}; Path=/; HttpOnly; SameSite=Lax`
    );
    res.end(
      mode === 'malformed'
        ? 'not-json'
        : JSON.stringify({ success: true, sessionCookie: cookie, user: { id: 'IDENTITY_CANARY' } })
    );
    return;
  }
  const cookie = req.headers.cookie?.match(/better-auth\.session_token=([^;]+)/)?.[1];
  if (req.url?.endsWith('/sign-out')) {
    if (
      req.method !== 'POST' ||
      req.headers.origin !== origin ||
      req.headers['content-type'] !== 'application/json' ||
      body !== '{}'
    ) {
      res.statusCode = 403;
    } else if (active.get(cookie ?? '')?.startsWith('cleanup-error')) {
      res.statusCode = 503;
    } else {
      if (active.get(cookie ?? '') === 'slow-teardown')
        await new Promise((done) => setTimeout(done, 4500));
      active.delete(cookie ?? '');
    }
    // Clear the jar even when server deletion failed: verification must catch the surviving row.
    res.setHeader('set-cookie', 'better-auth.session_token=; Path=/; Max-Age=0');
    res.end('{}');
    return;
  }
  if (req.url?.startsWith('/api/auth/get-session')) {
    verified.push(cookie ?? '');
    const bypass =
      req.url.includes('disableCookieCache=true') && req.url.includes('disableRefresh=true');
    res.end(bypass && cookie && active.has(cookie) ? '{"session":{"id":"present"}}' : 'null');
    return;
  }
  if (req.url === '/ready') cancel?.();
  res.end('<html><body>Smoke app ready</body></html>');
});

beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
});

async function runFixture(mode: string, extra = '') {
  mkdirSync(join(repo, '.tmp'), { recursive: true });
  const root = mkdtempSync(join(repo, '.tmp/smoke-cleanup-'));
  const smoke = join(root, 'tests/smoke');
  mkdirSync(smoke, { recursive: true });
  mkdirSync(join(root, 'node_modules/@playwright'), { recursive: true });
  symlinkSync(dirname(cli), join(root, 'node_modules/@playwright/test'), 'dir');
  for (const file of ['playwright.config.ts', 'fixtures.ts', 'deploy-check.ts', 'helpers']) {
    cpSync(join(repo, 'tests/smoke', file), join(smoke, file), { recursive: true });
  }
  writeFileSync(
    join(smoke, 'cleanup-probe.spec.ts'),
    `
    import { test, expect } from './fixtures';
    import { loginWithToken } from './helpers/auth';
    test.describe.configure({ retries: 0 });
    test('${mode}', async ({ context }) => {
      const page = await loginWithToken(context);
      await expect(page.locator('body')).toContainText('Smoke app ready');
      ${extra}
    });
    ${mode === 'early-stop' ? "test('must not start', async ({ context }) => { await loginWithToken(context); });" : ''}
  `
  );
  const before = sequence;
  verified.length = 0;
  try {
    const result = await new Promise<{ code: number | null; output: string }>((done) => {
      const child = spawn(
        process.execPath,
        [
          cli,
          'test',
          '--config',
          join(smoke, 'playwright.config.ts'),
          '--max-failures=1',
          ...(mode === 'traced' ? ['--trace=on'] : []),
          ...(mode === 'slow-teardown' ? ['--timeout=3000'] : []),
        ],
        {
          cwd: smoke,
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            SMOKE_TEST_API_URL: origin,
            SMOKE_TEST_URL: origin,
            SMOKE_TEST_TOKEN: `${TOKEN}-${mode}`,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      let output = '';
      child.stdout.on('data', (b) => {
        output += b;
      });
      child.stderr.on('data', (b) => {
        output += b;
      });
      cancel =
        mode === 'cancel'
          ? () => {
              cancel = undefined;
              child.kill('SIGINT');
            }
          : undefined;
      child.on('close', (code) => done({ code, output }));
    });
    expect(sequence - before, result.output).toBe(
      mode === 'traced' ? 0 : mode === 'multiple' ? 2 : 1
    );
    expect(verified).toHaveLength(sequence - before);
    expect(verified.every((cookie) => cookie.startsWith(COOKIE))).toBe(true);
    expect(active.get('unrelated')).toBe('preserve');
    expect(active.size).toBe(mode.startsWith('cleanup-error') ? 2 : 1);
    for (const canary of [TOKEN, COOKIE, 'IDENTITY_CANARY'])
      expect(result.output).not.toContain(canary);
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((f) =>
        f.isDirectory() ? files(join(dir, f.name)) : [join(dir, f.name)]
      );
    for (const file of files(join(root, '.codex'))) {
      if (mode !== 'traced') expect(file).not.toMatch(/\.zip$/);
      for (const canary of [TOKEN, COOKIE, 'IDENTITY_CANARY'])
        expect(readFileSync(file).includes(canary)).toBe(false);
    }
    return result;
  } finally {
    cancel = undefined;
    // Local fake server only, never revoke another live session.
    for (const key of active.keys()) if (key !== 'unrelated') active.delete(key);
    rmSync(root, { recursive: true, force: true });
  }
}

it('the real smoke helper/fixture revokes on success and for multiple logins in one context', async () => {
  expect((await runFixture('success')).code).toBe(0);
  expect((await runFixture('multiple', 'await loginWithToken(context);')).code).toBe(0);
}, 90_000);

it.each([
  ['traced', '', /Smoke authentication requires traces disabled/],
  ['cleanup-error-only', '', /Smoke session cleanup failed/],
  [
    'slow-teardown',
    'test.setTimeout(1000); await page.waitForTimeout(30_000);',
    /timeout.*exceeded/i,
  ],
  [
    'assertion',
    "expect('actual').toBe('ORIGINAL_ASSERTION_FAILURE');",
    /ORIGINAL_ASSERTION_FAILURE/,
  ],
  ['early-stop', "expect('actual').toBe('ORIGINAL_ASSERTION_FAILURE');", /1 did not run/],
  ['malformed', '', /Smoke token login response was not JSON/],
  ['timeout', 'test.setTimeout(1000); await page.waitForTimeout(30_000);', /timeout.*exceeded/i],
  [
    'cancel',
    "await context.request.get(process.env.SMOKE_TEST_API_URL + '/ready'); await page.waitForTimeout(30_000);",
    /interrupted/,
  ],
  [
    'cleanup-error',
    "expect('actual').toBe('ORIGINAL_ASSERTION_FAILURE');",
    /ORIGINAL_ASSERTION_FAILURE/,
  ],
])(
  'the real fixture cleans after %s and preserves original errors',
  async (mode, body, expected) => {
    const result = await runFixture(mode, body);
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toMatch(expected);
    if (mode.startsWith('cleanup-error')) {
      expect(result.output).toContain('sign-out HTTP 503; server session still present');
    }
  },
  60_000
);
