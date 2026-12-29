import { spawn } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';

import { expect, it } from 'vitest';

import { createOutput } from '../deploy/staging-service-lib.mjs';
import { createSmokeRequest, smoke } from '../deploy/staging-service-smoke.mjs';

const repo = resolve(import.meta.dirname, '../..');
const cli = createRequire(join(repo, 'apps/web/package.json')).resolve('@playwright/test/cli');
const TOKEN = 'SHARED_AUTH_TOKEN_CANARY';
const COOKIE = 'SHARED_AUTH_COOKIE_CANARY';
const IDENTITY = 'SHARED_AUTH_IDENTITY_CANARY';

async function exercise(mode: string, authMode = 'token') {
  const active = new Set(['unrelated']);
  const logins: string[] = [];
  let uses = 0;
  let verifications = 0;
  let cancelChild: (() => void) | undefined;
  let origin = '';
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('-login')) {
      logins.push(req.url);
      const login = JSON.parse(body);
      expect(login.token).toBe(TOKEN);
      if (authMode === 'workload-identity') expect(login.target).toBe('test-person');
      if (mode === '429') {
        res.writeHead(429);
        res.end(JSON.stringify({ token: TOKEN, cookie: COOKIE, user: IDENTITY }));
        return;
      }
      const cookie = `${COOKIE}_${logins.length}`;
      active.add(cookie);
      res.setHeader(
        'set-cookie',
        `better-auth.session_token=${cookie}; Path=/; HttpOnly; SameSite=Lax`
      );
      res.end(
        mode === 'malformed'
          ? 'not-json'
          : JSON.stringify({ success: true, user: IDENTITY, sessionCookie: COOKIE })
      );
      return;
    }
    const cookie = req.headers.cookie?.match(/better-auth\.session_token=([^;]+)/)?.[1];
    const signedIn = Boolean(cookie && active.has(cookie));
    if (req.url?.endsWith('/sign-out')) {
      expect(req.headers.origin).toBe(
        cookie === `${COOKIE}_1` ? 'https://api.example.test' : origin
      );
      expect(body).toBe('{}');
      expect(signedIn).toBe(true);
      active.delete(cookie!);
      res.setHeader('set-cookie', 'better-auth.session_token=; Path=/; Max-Age=0');
      res.end('{}');
    } else if (req.url?.startsWith('/api/auth/get-session')) {
      verifications++;
      expect(req.url).toContain('disableCookieCache=true&disableRefresh=true');
      // Verification must replay the original cookie, even after sign-out clears the jar.
      expect(req.headers.cookie).toContain(COOKIE);
      res.end(signedIn ? '{"session":{}}' : 'null');
    } else if (req.url === '/authenticated') {
      uses++;
      res.end(JSON.stringify({ signedIn: Boolean(signedIn) }));
      if (mode === 'cancel') cancelChild?.();
    } else {
      res.setHeader('content-type', 'text/html');
      res.end('<html><body>Smoke app ready</body></html>');
    }
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  mkdirSync(join(repo, '.tmp'), { recursive: true });
  const root = mkdtempSync(join(repo, '.tmp/smoke-shared-test-'));
  const suite = join(root, 'tests/smoke');
  mkdirSync(suite, { recursive: true });
  mkdirSync(join(root, 'node_modules/@playwright'), { recursive: true });
  symlinkSync(dirname(cli), join(root, 'node_modules/@playwright/test'), 'dir');
  for (const file of ['playwright.config.ts', 'fixtures.ts', 'deploy-check.ts', 'helpers'])
    cpSync(join(repo, 'tests/smoke', file), join(suite, file), { recursive: true });
  const prelude = `import { test, expect } from './fixtures';
    import { loginWithToken } from './helpers/auth';`;
  writeFileSync(
    join(suite, 'a.spec.ts'),
    `${prelude}
    for (const name of ['first', 'isolated']) test(name, async ({context}) => {
      const page = await loginWithToken(context);
      await expect(page.locator('body')).toContainText('Smoke app ready');
      expect(await page.evaluate(() => localStorage.getItem('test-state'))).toBe(null);
      await page.evaluate(() => localStorage.setItem('test-state', 'private to this test'));
      expect((await (await context.request.get(process.env.SMOKE_TEST_API_URL + '/authenticated')).json()).signedIn).toBe(true);
      ${mode === 'cancel' ? 'await page.waitForTimeout(30_000);' : ''}
      expect(process.env.SMOKE_TEST_TOKEN).toBeUndefined();
      expect(process.env.SAM_OIDC_TOKEN).toBeUndefined();
    });`
  );
  writeFileSync(
    join(suite, 'b.spec.ts'),
    `${prelude}
    test('another spec survives worker restart', async ({context}, info) => {
      await loginWithToken(context);
      expect((await (await context.request.get(process.env.SMOKE_TEST_API_URL + '/authenticated')).json()).signedIn).toBe(true);
      ${mode === 'retry' ? 'expect(info.retry).toBe(1);' : ''}
      ${mode === 'failure' ? 'expect(false).toBe(true);' : ''}
    });
    ${
      mode === 'fresh'
        ? `test('explicit sign-in still happens', async ({context}) => {
      await loginWithToken(context, { token: process.env.PROBE_FRESH_TOKEN });
      expect((await (await context.request.get(process.env.SMOKE_TEST_API_URL + '/authenticated')).json()).signedIn).toBe(true);
    });
    test('borrowed primary survives fresh-login teardown', async ({context}) => {
      await loginWithToken(context);
      expect((await (await context.request.get(process.env.SMOKE_TEST_API_URL + '/authenticated')).json()).signedIn).toBe(true);
    });`
        : ''
    }
    test.describe('anonymous', () => {
      test.use({ storageState: {cookies: [], origins: []} });
      test('has no borrowed session', async ({context}) => {
        expect((await (await context.request.get(process.env.SMOKE_TEST_API_URL + '/authenticated')).json()).signedIn).toBe(false);
      });
    });`
  );
  const printed: string[] = [];
  let statePath = '';
  let ran = false;
  try {
    const code = await smoke({ name: 'local', baseDomain: 'example.test' }, [], {
      env:
        authMode === 'token'
          ? { SMOKE_TEST_TOKEN: TOKEN }
          : {
              SMOKE_AUTH_MODE: authMode,
              SAM_OIDC_TOKEN: TOKEN,
              SMOKE_AUTH_TARGET: 'test-person',
            },
      out: createOutput({
        out: (s: string) => printed.push(s),
        err: (s: string) => printed.push(s),
      }),
      preparePlaywright: () => cli,
      createRequest: async () => {
        const request = await createSmokeRequest(cli);
        return {
          fetch: (url: string, init: object) =>
            request.fetch(`${origin}${new URL(url).pathname}${new URL(url).search}`, init),
          storageState: async (options: { path: string }) => {
            statePath = options.path;
            await request.storageState(options);
            if (mode === 'serialize-failure') throw new Error(COOKIE);
          },
          dispose: () => request.dispose(),
        };
      },
      run: async (_args: string[], env: NodeJS.ProcessEnv) => {
        ran = true;
        expect(active.has(`${COOKIE}_1`)).toBe(true);
        expect(statSync(env.SMOKE_AUTH_STATE!).mode & 0o777).toBe(0o600);
        expect(statSync(dirname(env.SMOKE_AUTH_STATE!)).mode & 0o777).toBe(0o700);
        return new Promise<number>((done) => {
          const child = spawn(
            process.execPath,
            [
              cli,
              'test',
              '--config',
              join(suite, 'playwright.config.ts'),
              '--trace=off',
              '--max-failures=1',
              ...(mode === 'failure' ? ['--retries=0'] : []),
            ],
            {
              cwd: suite,
              env: {
                ...env,
                PATH: process.env.PATH,
                HOME: process.env.HOME,
                SMOKE_TEST_URL: origin,
                SMOKE_TEST_API_URL: origin,
                ...(mode === 'fresh' ? { PROBE_FRESH_TOKEN: TOKEN } : {}),
              },
              stdio: ['ignore', 'pipe', 'pipe'],
            }
          );
          child.stdout.on('data', (b) => printed.push(String(b)));
          child.stderr.on('data', (b) => printed.push(String(b)));
          cancelChild = () => {
            cancelChild = undefined;
            child.kill('SIGINT');
          };
          child.on('close', (status) => done(status ?? 1));
        });
      },
    });
    expect(logins).toEqual([
      `/api/auth/${authMode === 'token' ? 'token' : 'workload-identity'}-login`,
      ...(mode === 'fresh' ? ['/api/auth/token-login'] : []),
    ]);
    expect(active).toEqual(new Set(['unrelated']));
    expect(verifications).toBe(mode === '429' ? 0 : mode === 'fresh' ? 2 : 1);
    expect(existsSync(statePath)).toBe(false);
    const output = printed.join('\n');
    for (const secret of [TOKEN, COOKIE, IDENTITY]) expect(output).not.toContain(secret);
    const files = (dir: string): string[] =>
      existsSync(dir)
        ? readdirSync(dir, { withFileTypes: true }).flatMap((f) =>
            f.isDirectory() ? files(join(dir, f.name)) : [join(dir, f.name)]
          )
        : [];
    for (const file of files(join(root, '.codex'))) {
      expect(file).not.toMatch(/\.zip$/);
      for (const secret of [TOKEN, COOKIE, IDENTITY])
        expect(readFileSync(file).includes(secret)).toBe(false);
    }
    return { code, output, uses, ran };
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
    rmSync(root, { recursive: true, force: true });
  }
}

it.each(['token', 'workload-identity'])(
  'one %s sign-in spans specs, isolated contexts and worker restarts',
  async (authMode) => {
    const result = await exercise('retry', authMode);
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('1 flaky');
    expect(result.uses).toBe(5);
  },
  90_000
);

it.each(['failure', '429', 'malformed', 'serialize-failure'])(
  'shared session is safely retired after %s without more logins',
  async (mode) => {
    const result = await exercise(mode);
    expect(result.code, result.output).not.toBe(0);
    expect(result.ran).toBe(mode === 'failure');
    if (mode === '429') expect(result.output).toContain('HTTP 429');
  },
  90_000
);

it('an explicit sign-in in shared mode owns only its new session', async () => {
  const result = await exercise('fresh');
  expect(result.code, result.output).toBe(0);
  expect(result.uses).toBe(6);
}, 90_000);

it('an interrupted shared-session child retires the owner session and private state', async () => {
  const result = await exercise('cancel');
  expect(result.code, result.output).not.toBe(0);
  expect(result.ran).toBe(true);
  expect(result.output).toContain('interrupted');
}, 90_000);
