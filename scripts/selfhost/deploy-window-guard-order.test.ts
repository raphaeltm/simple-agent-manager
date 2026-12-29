/**
 * The SAM tools request window guard (scripts/deploy/mcp-rate-window-guard.ts) must refuse before
 * the deploy applies a single migration. Migration 0288 writes the 60-second window into the
 * activation record, which cannot be changed afterwards; refused after the migration, an
 * installation would be left with a running Worker whose window no longer matches the record.
 *
 * Each case runs the real `pnpm selfhost:deploy` entry (deploy.ts) past planning, as an operator
 * does. Only the external commands are fakes: celld (CELLD_BIN) records every call and stops the
 * deploy at its first one, `pnpm` (the workspace build) and `docker` (no stack running) record and
 * succeed. The control proves the same box reaches `celld d1 migrations apply`, so a refusal
 * with no celld call cannot pass because the harness never got that far.
 */
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CHILD_TEST_TIMEOUT_MS, runDeploy, writeBox } from './deploy-harness.js';

let dir: string;
let calls: string;
let env: NodeJS.ProcessEnv;

/**
 * An executable that appends `[name, ...argv]` to the calls file, then runs `script`. The path is
 * written into the script because the deploy gives celld only a filtered environment
 * (celldChildEnv).
 */
function fakeCommand(path: string, name: string, script: string): void {
  writeFileSync(
    path,
    `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify([${JSON.stringify(name)}, ...args]) + '\\n');
${script}
`,
    { mode: 0o755 }
  );
}

function recorded(name: string): string[][] {
  return readFileSync(calls, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[])
    .filter((call) => call[0] === name)
    .map((call) => call.slice(1));
}

beforeEach(() => {
  const scratch = resolve(import.meta.dirname, '../../.tmp');
  mkdirSync(scratch, { recursive: true });
  dir = mkdtempSync(join(scratch, 'sam-window-order-'));
  calls = join(dir, 'calls');
  writeFileSync(calls, '');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  // No stack is running: `compose ps` lists nothing, and nothing else is expected of docker.
  fakeCommand(
    join(bin, 'docker'),
    'docker',
    'if (args.includes("ps")) { process.stdout.write("[]"); process.exit(0); }\nprocess.exit(90);'
  );
  // The workspace build (buildApiDependencies) succeeds without building anything.
  fakeCommand(join(bin, 'pnpm'), 'pnpm', 'process.exit(0);');
  // Every celld call is recorded, then fails with an error that is not "no leases", so the deploy
  // stops at its first celld call: with --skip-vm-agent, that is `celld d1 migrations apply`.
  fakeCommand(
    join(bin, 'fake-celld'),
    'celld',
    'process.stderr.write("fake celld: stop here\\n");\nprocess.exit(3);'
  );
  const web = join(dir, 'web');
  mkdirSync(web);
  writeFileSync(join(web, 'index.html'), '<!doctype html>');
  env = {
    PATH: `${bin}:${process.env.PATH}`,
    CELLD_BIN: join(bin, 'fake-celld'),
    SELFHOST_PREDEPLOY_MIGRATION_ATTEMPTS: '1',
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function deployWith(box: string[], secrets: string[]) {
  const envFile = writeBox(dir, box);
  const init = await runDeploy(envFile, ['--init'], env);
  expect(init.status, init.out).toBe(0);
  const secretsPath = join(dir, '.state', 'secrets.env');
  appendFileSync(secretsPath, secrets.map((line) => `${line}\n`).join(''), { mode: 0o600 });
  // The deploy refuses a secrets.env others can read.
  chmodSync(secretsPath, 0o600);
  writeFileSync(calls, '');
  return runDeploy(envFile, ['--skip-vm-agent', '--web-dist', join(dir, 'web')], env);
}

const BOXES = [
  ['legacy-plaintext', ['SAM_KEY_PROVIDER=legacy-plaintext']],
  ['sealed', []],
] as const;

describe(
  'selfhost:deploy refuses a SAM tools window before any migration',
  {
    timeout: CHILD_TEST_TIMEOUT_MS * 2,
  },
  () => {
    it.each(BOXES)('%s box: window 30 is refused and celld is never called', async (_, box) => {
      const result = await deployWith([...box], ['MCP_RATE_LIMIT_WINDOW_SECONDS=30']);
      expect(result.status).toBe(1);
      expect(result.out).toContain(
        'MCP_RATE_LIMIT_WINDOW_SECONDS=30 differs from the 60-second window'
      );
      expect(recorded('celld')).toEqual([]);
      // Refused while planning, before the build, too.
      expect(recorded('pnpm')).toEqual([]);
    });

    it.each(BOXES)(
      '%s box: control, without the window the deploy reaches the migrations',
      async (_, box) => {
        const result = await deployWith([...box], []);
        expect(result.status).toBe(1);
        expect(result.out).toContain('celld d1 migrations apply');
        expect(result.out).not.toContain('MCP_RATE_LIMIT_WINDOW_SECONDS');
        const celld = recorded('celld');
        expect(celld.length).toBe(1);
        expect(celld[0]?.slice(0, 3)).toEqual(['d1', 'migrations', 'apply']);
      }
    );
  }
);
