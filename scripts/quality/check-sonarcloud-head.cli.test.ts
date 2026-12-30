/**
 * The real command CI runs (`pnpm quality:sonarcloud-head`), as a child process against
 * a local fake GitHub API: its exit status is what fails the job, and the in-process
 * tests call `runSonarcloudGate` directly, so they cannot see whether the script sets it.
 */
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { failedRun, HEAD, PUSHED_AT, SONAR_APP, sonarRun } from './sonarcloud-gate-test-helpers';

const SCRIPT = resolve(__dirname, 'check-sonarcloud-head.ts');
const TSX = resolve(__dirname, '../../node_modules/.bin/tsx');

let server: Server;
let apiUrl = '';
let runs: unknown[] = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    response.setHeader('content-type', 'application/json');
    if (url.pathname === `/repos/o/r/commits/${HEAD}/check-runs`) {
      response.end(JSON.stringify({ check_runs: runs }));
    } else if (url.pathname === `/repos/o/r/commits/${HEAD}/check-suites`) {
      response.end(JSON.stringify({ check_suites: [{ app: SONAR_APP, created_at: PUSHED_AT }] }));
    } else if (url.pathname === '/graphql') {
      response.end(
        JSON.stringify({ data: { repository: { pullRequest: { comments: { nodes: [] } } } } })
      );
    } else {
      response.statusCode = 404;
      response.end('{}');
    }
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((done) => server.close(() => done())));

function runCli(mode: 'block' | 'report'): Promise<{ status: number | null; output: string }> {
  return new Promise((done) => {
    const child = spawn(TSX, [SCRIPT], {
      env: {
        PATH: process.env.PATH,
        GITHUB_TOKEN: 'test-token',
        GITHUB_REPOSITORY: 'o/r',
        GITHUB_API_URL: apiUrl,
        SONARCLOUD_HEAD_SHA: HEAD,
        SONARCLOUD_PR_NUMBER: '1',
        SONARCLOUD_GATE_ON_FAILURE: mode,
        SONARCLOUD_GATE_ON_MISSING: mode,
        SONARCLOUD_API_ATTEMPTS: '1',
      },
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += String(chunk)));
    child.stderr.on('data', (chunk) => (output += String(chunk)));
    child.on('close', (status) => done({ status, output }));
  });
}

describe('the CLI exit status', () => {
  it('exits 1 on a red head in block mode', async () => {
    runs = [failedRun()];
    const result = await runCli('block');
    expect(result.output).toContain('SonarCloud blocks this merge');
    expect(result.output).toContain(`chance to run began: ${PUSHED_AT}`);
    expect(result.status).toBe(1);
  }, 60_000);

  it('retains the wait clock when analysis is missing', async () => {
    runs = [];
    const result = await runCli('block');
    expect(result.output).toContain(`chance to run began: ${PUSHED_AT}`);
    expect(result.status).toBe(1);
  }, 60_000);

  it('exits 0 on the same red head in report mode, with a warning', async () => {
    runs = [failedRun()];
    const result = await runCli('report');
    expect(result.output).toContain('::warning title=SonarCloud (report-only)::');
    expect(result.status).toBe(0);
  }, 60_000);

  it('control: exits 0 on a green head in block mode', async () => {
    runs = [sonarRun()];
    const result = await runCli('block');
    expect(result.output).toContain('Verdict: **pass**');
    expect(result.output).not.toContain('chance to run began');
    expect(result.status).toBe(0);
  }, 60_000);
});
