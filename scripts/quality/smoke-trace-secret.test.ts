import { execFile } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Runs the real smoke-test Playwright config (copied byte for byte with its helpers) against a
// local server, with a test that fails once so its retry is traced under `on-first-retry`. A trace
// records the headers passed to request.fetch() and route.fetch(), so with the deploy-check secret
// set it would write the value into trace.zip, which GitHub log masking never sees (Codex P1 on
// #3014). Only a dummy value is used here.

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SECRET = 'DEPLOY_CHECK_TRACE_CANARY_5c1e9b';
// The pinned @playwright/test that apps/web already depends on.
const playwrightCli = createRequire(join(repo, 'apps/web/package.json')).resolve(
  '@playwright/test/cli'
);
const playwrightPackage = dirname(playwrightCli);

const SPEC = `import { deployCheckFetch, expect, test } from './fixtures';

test('fails once, then passes on its retry', async ({ request }, testInfo) => {
  const response = await deployCheckFetch(request, process.env.PROBE_URL ?? '');
  expect(response.status()).toBe(200);
  expect(testInfo.retry).toBe(1);
});
`;

function filesUnder(dir: string): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) =>
    entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [join(dir, entry.name)]
  );
}

describe('smoke-test traces with the deploy-check secret (real Playwright run)', () => {
  let server: ReturnType<typeof createServer>;
  let probeUrl = '';
  const seen: IncomingHttpHeaders[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      seen.push(req.headers);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"status":"healthy"}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    probeUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/health`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  // A throwaway copy of tests/smoke laid out as in the repository, so the config's relative
  // outputDir lands inside it, and with @playwright/test resolvable from it.
  async function runSmokeConfig(secret?: string) {
    const root = mkdtempSync(join(tmpdir(), 'smoke-trace-'));
    const smoke = join(root, 'tests', 'smoke');
    mkdirSync(smoke, { recursive: true });
    mkdirSync(join(root, 'node_modules', '@playwright'), { recursive: true });
    symlinkSync(playwrightPackage, join(root, 'node_modules', '@playwright', 'test'), 'dir');
    for (const file of ['playwright.config.ts', 'fixtures.ts', 'deploy-check.ts']) {
      copyFileSync(join(repo, 'tests', 'smoke', file), join(smoke, file));
    }
    writeFileSync(join(smoke, 'retry-probe.spec.ts'), SPEC);

    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      PROBE_URL: probeUrl,
    };
    if (secret) env.DEPLOY_CHECK_HEADER_VALUE = secret;
    seen.length = 0;
    const result = await new Promise<{ code: number; output: string }>((resolve) => {
      execFile(
        process.execPath,
        [playwrightCli, 'test', '--config', join(smoke, 'playwright.config.ts')],
        { cwd: smoke, env, timeout: 100_000 },
        (error, stdout, stderr) =>
          resolve({ code: error ? Number(error.code ?? 1) : 0, output: `${stdout}${stderr}` })
      );
    });
    const files = filesUnder(join(root, '.codex', 'tmp', 'smoke-test-results'));
    return { root, files, ...result };
  }

  it('records no trace when the secret is set, and no output file holds it', async () => {
    const run = await runSmokeConfig(SECRET);
    try {
      // Liveness: the run executed, failed once and passed on its retry, sending the header both times.
      expect(run.code, run.output).toBe(0);
      expect(run.output).toMatch(/1 flaky/);
      expect(seen.map((headers) => headers['x-sam-deploy-check'])).toEqual([SECRET, SECRET]);

      expect(run.files.filter((file) => file.endsWith('.zip'))).toEqual([]);
      for (const file of run.files) {
        expect(readFileSync(file).includes(SECRET), file).toBe(false);
      }
      expect(run.output).not.toContain(SECRET);
    } finally {
      rmSync(run.root, { recursive: true, force: true });
    }
  }, 120_000);

  // The config is the only guard: a `--trace` flag on the command line overrides it.
  it('no workflow passes --trace to a Playwright run', () => {
    const dir = join(repo, '.github', 'workflows');
    for (const name of readdirSync(dir)) {
      const lines = readFileSync(join(dir, name), 'utf8').split('\n');
      const runs = lines.filter((line) => /playwright[^\n]*\stest\b/.test(line));
      for (const line of runs) expect(line, name).not.toMatch(/--trace\b/);
    }
  });

  it('still traces the first retry when the secret is not set', async () => {
    const run = await runSmokeConfig();
    try {
      expect(run.code, run.output).toBe(0);
      expect(run.output).toMatch(/1 flaky/);
      expect(seen.map((headers) => headers['x-sam-deploy-check'])).toEqual([undefined, undefined]);
      expect(run.files.filter((file) => file.endsWith('trace.zip'))).toHaveLength(1);
    } finally {
      rmSync(run.root, { recursive: true, force: true });
    }
  }, 120_000);
});
