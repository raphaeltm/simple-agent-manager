import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { expect, it } from 'vitest';

import { loadWorkflow } from './ci-job-simulator';

const workflow = '.github/workflows/ci.yml';
const review = '.github/workflows/coderabbit-bot-review.yml';
const dispatch =
  'on: {workflow_dispatch: {}}\npermissions: {}\njobs:\n  request-review:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: gh pr comment\n';
const bound = dispatch.replace('    steps:', '    environment: coderabbit-review\n    steps:');
const ci =
  'jobs:\n  vm-agent-test:\n    timeout-minutes: 10\n    steps:\n      - run: go test ./...\n' +
  '  code-quality:\n    steps:\n      - run: pnpm exec vitest run --config scripts/quality/vitest.config.ts ci-staging-proof.test.ts\n';
const audit = 'apps/web/tests/playwright/chat-audit.spec.ts';
const docs = 'docs/guide.md';
const api = 'apps/api/src/index.ts';
const script = 'scripts/ci/verify-vm-agent-reproducible-build.sh';
const suite = 'apps/web/tests/unit/foo.test.ts';
const quarantine = 'apps/web/tests/playwright/visual-audit-quarantine.txt';

function check(files: Record<string, string | null>) {
  const cwd = mkdtempSync(join(tmpdir(), 'proof-event-'));
  const git = (...args: string[]) =>
    execFileSync('/usr/bin/git', args, { cwd, encoding: 'utf8' }).trim();
  function commit(changes: typeof files) {
    for (const [file, value] of Object.entries(changes)) {
      const path = join(cwd, file);
      mkdirSync(dirname(path), { recursive: true });
      if (value === null) rmSync(path);
      else if (value === 'symlink') symlinkSync(api, path);
      else writeFileSync(path, value);
    }
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'change');
    return git('rev-parse', 'HEAD');
  }
  try {
    git('init', '-q');
    const base = commit({
      [api]: 'runtime',
      'apps/api/tests/unit/old.test.ts': 'test',
      [script]: 'test',
      'scripts/ci/run-with-apt-mirror-fallback.sh': 'shared',
      'scripts/ci/prepare-devcontainer-fixture-images.sh': 'shared',
      [workflow]: ci,
      [review]: dispatch,
      [quarantine]: 'old-audit.spec.ts\n',
    });
    const sha = commit(files);
    const event = join(cwd, 'event');
    const output = join(cwd, 'output');
    writeFileSync(
      event,
      JSON.stringify({
        pull_request: {
          number: 73,
          base: { sha: base },
          head: { sha },
          labels: [{ name: 'docs' }],
          body: 'No staging needed',
        },
      })
    );
    const result = spawnSync(
      process.execPath,
      ['--import', import.meta.resolve('tsx'), join(import.meta.dirname, 'check-staging-video.ts')],
      { cwd, encoding: 'utf8', env: { GITHUB_EVENT_PATH: event, GITHUB_OUTPUT: output } }
    );
    if (result.status !== 0) {
      expect(result.stderr).toMatch(/Missing PR read token/);
      return 'video';
    }
    return JSON.parse(
      readFileSync(output, 'utf8')
        .trim()
        .replace(/^proof=/, '')
    );
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
}

it.each<[string, Record<string, string | null>]>([
  ['Pages worker', { 'apps/www/public/_worker.js/index.js': 'edit' }],
  ['Pages routes', { 'apps/www/public/_routes.json': 'edit' }],
  ['shared installer font', { 'apps/www/public/fonts/Chillax-Variable.woff2': 'edit' }],
  ['shared installer image', { 'apps/www/public/images/sam-head.png': 'edit' }],
  ['site manifest', { 'apps/www/package.json': 'change' }],
  ['dispatch deployment', { [review]: bound.replace('gh pr comment', 'pnpm deploy') }],
  ['dispatch trigger', { [review]: bound.replace('workflow_dispatch', 'push') }],
  ['mixed API', { [docs]: 'text', [api]: 'new runtime' }],
  ['moved runtime', { [api]: null, [docs]: 'runtime' }],
  ['docs extension', { 'docs/worker.ts': 'runtime' }],
  ['docs-looking path', { 'apps/web/public/docs/file.md': 'runtime' }],
  ['deploy workflow', { [workflow]: ci.replace('go test ./...', 'pnpm deploy') }],
  [
    'changed job environment',
    { [workflow]: ci.replace('    steps:', '    environment: release\n    steps:') },
  ],
  ['other workflow', { '.github/workflows/deploy.yml': ci }],
  ['deploy script', { 'scripts/deploy/install.ts': 'runtime' }],
  ['wrangler config', { 'apps/api/wrangler.toml': 'runtime' }],
  ['migration', { 'apps/api/src/db/migrations/0001.sql': 'runtime' }],
  ['cloud init', { 'packages/cloud-init/src/test.ts': 'runtime' }],
  ['symlink', { [docs]: 'symlink' }],
  ['quarantined', { 'apps/web/tests/playwright/old-audit.spec.ts': 'test' }],
  ['staging smoke', { 'apps/web/tests/playwright/staging-helpers.ts': 'test' }],
  ['installer dependency', { 'scripts/ci/run-with-apt-mirror-fallback.sh': 'edit' }],
  ['shared fixture builder', { 'scripts/ci/prepare-devcontainer-fixture-images.sh': 'edit' }],
  [
    'Go build constraint',
    { 'packages/vm-agent/internal/server/new_test.go': '//go:build integration' },
  ],
  ['ignored Go directory', { 'packages/cli/_tools/main_test.go': 'package main' }],
  ['combined Go platform', { 'packages/cli/main_darwin_amd64_test.go': 'package main' }],
  ['other OS', { 'packages/cli/main_darwin_test.go': 'package main' }],
  ['unknown CI test', { 'scripts/quality/ci-unknown.test.ts': 'test' }],
  ['quality program next to test', { 'scripts/quality/deploy-reusable-workflow.ts': 'code' }],
  ['selector itself', { 'scripts/quality/staging-proof.ts': 'code' }],
  ['unselected quality test', { 'scripts/quality/smoke-deploy-check.test.ts': 'test' }],
  ['nested quality test', { 'scripts/quality/deploy/new.test.ts': 'test' }],
  ['undiscovered web test', { 'apps/web/tests/unit/wrong.spec.ts': 'test' }],
  [
    'helper with removed test',
    { 'apps/api/tests/unit/old.test.ts': null, 'apps/api/tests/helpers/data.ts': 'fixture' },
  ],
  ['helper alone', { 'apps/api/tests/helpers/data.ts': 'test' }],
  ['unmapped CI script', { 'scripts/ci/publish.sh': 'deploy' }],
])('requires video through the CLI for %s', (_, files) => {
  expect(check(files)).toBe('video');
});

it.each([
  'deploy-reusable-workflow',
  'release-commit-selection',
  'check-worker-bundle',
  'claude-workflow',
  'sync-wrangler-config',
  'do-migration-compatibility',
])('requires Validate Deploy Scripts for %s alone', (file) => {
  expect(check({ [`scripts/quality/${file}.test.ts`]: 'test' })).toEqual([
    'deploy-scripts',
    'secret-scan',
  ]);
});

it('keeps listed CI wiring tests on Code Quality Checks', () => {
  expect(check({ 'scripts/quality/ci-staging-proof.test.ts': 'test' })).toEqual([
    'code-quality',
    'secret-scan',
  ]);
});

it('selects the public site checks and validates the main-only review job', () => {
  expect(check({ 'apps/www/src/pages/index.astro': 'page', [review]: bound })).toEqual([
    'secret-scan',
    'test-packages',
    'workspace-quality-surfaces',
  ]);
});

it('collects proof from every class in the same event', () => {
  expect(
    check({
      [docs]: 'text',
      [suite]: 'test',
      [audit]: 'audit',
      [script]: 'verify',
      [workflow]: ci.replace('10', '15'),
    })
  ).toEqual([
    'playwright-visual',
    'secret-scan',
    'test-web',
    'vm-agent-reproducible-build',
    'vm-agent-test',
  ]);
});

it('requires both Go jobs and the suite using the API fixture', () => {
  expect(
    check({
      'packages/vm-agent/internal/bootstrap/example_test.go': 'package bootstrap',
      'apps/api/tests/helpers/data.ts': 'fixture',
      'apps/api/tests/unit/request.test.ts': 'test',
    })
  ).toEqual(['secret-scan', 'test-api', 'vm-agent-integration', 'vm-agent-test']);
});

it('checks repository prose without allocating staging', () => {
  expect(check({ 'tasks/active/one.md': 'text', '.claude/rules/example.md': 'rule' })).toEqual([
    'secret-scan',
  ]);
});

it('uploads only the exact-head fingerprint produced by the staging step', () => {
  const steps = loadWorkflow().jobs['secret-scan']!.steps!;
  const check = steps.findIndex((s) => s.run?.includes('check-staging-video.ts'));
  expect(steps[check]).toHaveProperty('id', 'staging');
  expect(steps[check + 1]).toMatchObject({
    if: "steps.staging.outputs.receipt != ''",
    uses: expect.stringMatching(/^actions\/upload-artifact@/),
    with: {
      name: '${{ steps.staging.outputs.receipt }}',
      path: '${{ runner.temp }}/staging-receipt.txt',
      'if-no-files-found': 'error',
    },
  });
});

it('requires success for every selected job in the required ready PR gate', () => {
  const jobs = loadWorkflow().jobs;
  const gate = jobs['durable-object-workers']!;
  const step = gate.steps!.find((s) => s.name === 'Require selected PR proof')!;
  expect(step.if).toBe("github.event_name == 'pull_request'");
  expect(step.env?.NEEDS_JSON).toBe('${{ toJSON(needs) }}');
  expect(jobs['secret-scan']).toHaveProperty('outputs.proof', '${{ steps.staging.outputs.proof }}');
  const verdict = (proof?: string, result?: string) =>
    spawnSync('bash', ['-e', '-c', step.run!], {
      env: {
        NEEDS_JSON: JSON.stringify({
          'secret-scan': { result: 'success', outputs: { proof } },
          'test-web': { result },
          other: { result: 'skipped' },
        }),
      },
    }).status;
  const proof = JSON.stringify(['secret-scan', 'test-web']);
  expect(verdict(proof, 'success')).toBe(0);
  for (const status of ['skipped', 'failure', 'cancelled', undefined])
    expect(verdict(proof, status)).toBe(1);
  for (const bad of [undefined, '', '[]', '{}', 'null', 'wrong'])
    expect(verdict(bad, 'success')).not.toBe(0);
});
