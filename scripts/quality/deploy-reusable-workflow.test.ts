import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as TOML from '@iarna/toml';
import { describe, expect, it } from 'vitest';

import { OMITTED_WORKER_VAR_DEFAULTS } from '../deploy/worker-var-defaults.js';
import { WORKER_VAR_OVERRIDE_NAMES } from '../deploy/worker-var-override-names.js';

const workflow = readFileSync(
  new URL('../../.github/workflows/deploy-reusable.yml', import.meta.url),
  'utf8'
);
const syncWranglerConfig = readFileSync(
  new URL('../deploy/sync-wrangler-config.ts', import.meta.url),
  'utf8'
);
const publishVmAgentArtifactsPath = fileURLToPath(
  new URL('../deploy/publish-vm-agent-artifacts.sh', import.meta.url)
);
const publishVmAgentArtifacts = readFileSync(publishVmAgentArtifactsPath, 'utf8');
const resolveVmAgentReleasePath = fileURLToPath(
  new URL('../deploy/resolve-vm-agent-release.sh', import.meta.url)
);

interface AgentReleaseRepo {
  directory: string;
  firstAgentCommit: string;
  latestAgentCommit: string;
  /** Touches `packages/vm-agent/.claude/`, which cannot change the binary. */
  agentDocsCommit: string;
  /** Touches only `*_test.go`, which is never linked into a non-test build. */
  agentTestOnlyCommit: string;
  /** HEAD. A Worker-only deploy is the case that used to evict the whole pool. */
  workerOnlyCommit: string;
}

/**
 * Build a real repository whose history interleaves VM-agent commits with
 * Worker-only commits. The defect this guards against is only visible across
 * more than one commit, so a single-commit fixture cannot observe it.
 */
/**
 * Run `body` against a throwaway agent-history repo, cleaning up unconditionally.
 *
 * Every caller previously repeated create/try/finally-rmSync, which both
 * duplicated the cleanup contract six times and left the temp directory behind
 * when setup itself threw (setup runs outside the caller's `try`).
 */
function withAgentReleaseRepo<T>(body: (repo: AgentReleaseRepo) => T): T {
  const directory = mkdtempSync(join(tmpdir(), 'sam-agent-release-'));
  try {
    return body(buildAgentReleaseRepo(directory));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function buildAgentReleaseRepo(directory: string): AgentReleaseRepo {
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim();

  git('-c', 'init.defaultBranch=main', 'init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'SAM Test');

  mkdirSync(join(directory, 'scripts', 'deploy'), { recursive: true });
  writeFileSync(
    join(directory, 'scripts', 'deploy', 'resolve-vm-agent-release.sh'),
    readFileSync(resolveVmAgentReleasePath, 'utf8')
  );
  mkdirSync(join(directory, 'packages', 'vm-agent'), { recursive: true });
  mkdirSync(join(directory, 'apps', 'api'), { recursive: true });

  writeFileSync(join(directory, 'packages', 'vm-agent', 'main.go'), 'package main // v1\n');
  git('add', '.');
  git('commit', '-m', 'agent v1');
  const firstAgentCommit = git('rev-parse', 'HEAD');

  writeFileSync(join(directory, 'packages', 'vm-agent', 'main.go'), 'package main // v2\n');
  git('add', '.');
  git('commit', '-m', 'agent v2');
  const latestAgentCommit = git('rev-parse', 'HEAD');

  // A rule/doc commit INSIDE packages/vm-agent. `.claude/rules/02` mandates a rule
  // update on every bug fix and those rules are co-located with the agent, so this
  // is the common case, not an edge case.
  mkdirSync(join(directory, 'packages', 'vm-agent', '.claude', 'rules'), { recursive: true });
  writeFileSync(
    join(directory, 'packages', 'vm-agent', '.claude', 'rules', '54-rollout.md'),
    '# rollout rule\n'
  );
  git('add', '.');
  git('commit', '-m', 'docs inside the agent directory');
  const agentDocsCommit = git('rev-parse', 'HEAD');

  // Test files are never linked into a non-test Go build. Both a top-level and a
  // NESTED file, because the two are matched by different pathspec patterns and a
  // change to either would otherwise break silently.
  writeFileSync(join(directory, 'packages', 'vm-agent', 'main_test.go'), 'package main // t1\n');
  mkdirSync(join(directory, 'packages', 'vm-agent', 'internal', 'acp'), { recursive: true });
  writeFileSync(
    join(directory, 'packages', 'vm-agent', 'internal', 'acp', 'host_test.go'),
    'package acp // t1\n'
  );
  git('add', '.');
  git('commit', '-m', 'agent tests only');
  const agentTestOnlyCommit = git('rev-parse', 'HEAD');

  writeFileSync(join(directory, 'apps', 'api', 'index.ts'), 'export const x = 1;\n');
  git('add', '.');
  git('commit', '-m', 'worker only');
  const workerOnlyCommit = git('rev-parse', 'HEAD');

  return {
    directory,
    firstAgentCommit,
    latestAgentCommit,
    agentDocsCommit,
    agentTestOnlyCommit,
    workerOnlyCommit,
  };
}

/**
 * A repo whose tree contains the resolver but no VM-agent build inputs, so the
 * release cannot resolve. Shared by the script-level and step-level fail-closed
 * tests, which otherwise duplicate the whole fixture.
 */
function withRepoLackingAgentInputs<T>(body: (directory: string, head: string) => T): T {
  const directory = mkdtempSync(join(tmpdir(), 'sam-agent-release-no-inputs-'));
  try {
    const git = (...args: string[]): string =>
      execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim();
    git('-c', 'init.defaultBranch=main', 'init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'SAM Test');
    mkdirSync(join(directory, 'scripts', 'deploy'), { recursive: true });
    writeFileSync(
      join(directory, 'scripts', 'deploy', 'resolve-vm-agent-release.sh'),
      readFileSync(resolveVmAgentReleasePath, 'utf8')
    );
    git('add', '.');
    git('commit', '-m', 'no agent build inputs');

    return body(directory, git('rev-parse', 'HEAD'));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function runReleaseResolver(
  directory: string,
  deploySha: string
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync('bash', ['scripts/deploy/resolve-vm-agent-release.sh', deploySha], {
    cwd: directory,
    encoding: 'utf8',
  });
  return { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
}

function releaseFieldsFrom(stdout: string): Record<string, string> {
  return Object.fromEntries(
    stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const index = line.indexOf('=');
        return [line.slice(0, index), line.slice(index + 1)];
      })
  );
}

/** The release the resolver prints for `sha`, asserting it succeeded. */
function releaseOf(directory: string, sha: string): Record<string, string> {
  const result = runReleaseResolver(directory, sha);
  expect(result.status, result.stderr).toBe(0);
  const fields = releaseFieldsFrom(result.stdout);
  expect(fields.release).toMatch(/^[0-9a-f]{40}$/);
  return fields;
}

/** Every commit ID in the repo, so a test can assert the release is none of them. */
function allCommits(directory: string): string[] {
  return execFileSync('git', ['rev-list', '--all'], { cwd: directory, encoding: 'utf8' })
    .trim()
    .split('\n');
}

function stepBlock(stepName: string): string {
  const pattern = new RegExp(
    String.raw`      - name: ${stepName}[\s\S]*?(?=\n      - name:|\n      #|$)`
  );
  const block = workflow.match(pattern)?.[0];

  expect(block).toBeDefined();
  if (!block) {
    throw new Error(`Unable to find workflow step: ${stepName}`);
  }
  return block;
}

/**
 * The value the repository ships for a Worker var without any GitHub Environment override: its
 * top-level `[vars]` entry, else the code default recorded for a var wrangler.toml omits.
 */
function checkedInDefault(name: string): string | undefined {
  const vars = (
    TOML.parse(readFileSync(new URL('../../apps/api/wrangler.toml', import.meta.url), 'utf8')) as {
      vars?: Record<string, unknown>;
    }
  ).vars;
  if (vars && Object.prototype.hasOwnProperty.call(vars, name)) return String(vars[name]);
  return OMITTED_WORKER_VAR_DEFAULTS[name];
}

function extractOptionalWorkerEnvVars(): string[] {
  // The checked-in `[vars]` argument precedes the list so differing overrides can be logged.
  expect(syncWranglerConfig).toContain(
    'getOptionalProcessEnvVars(topLevel.vars, WORKER_VAR_OVERRIDE_NAMES)'
  );
  const vars = [...WORKER_VAR_OVERRIDE_NAMES];
  expect(vars).toContain('CF_CONTAINER_ENABLED');
  expect(vars).toContain('SANDBOX_ENABLED');
  expect(vars).toContain('MAX_CONCURRENT_SETUP_SESSIONS');

  return vars;
}

const DIRECT_SYNC_ENV_MAPPINGS = {
  PULUMI_STACK: 'PULUMI_STACK: ${{ steps.pulumi-select.outputs.stack_name }}',
  CF_API_TOKEN: 'CF_API_TOKEN: ${{ secrets.CF_API_TOKEN }}',
  CLOUDFLARE_API_TOKEN: 'CLOUDFLARE_API_TOKEN: ${{ secrets.CF_API_TOKEN }}',
  ARTIFACTS_BINDING_ENABLED: 'ARTIFACTS_BINDING_ENABLED: ${{ vars.ARTIFACTS_BINDING_ENABLED }}',
  SETUP_FORCE: 'SETUP_FORCE: ${{ vars.SETUP_FORCE }}',
  BASE_DOMAIN: 'BASE_DOMAIN: ${{ steps.deploy_resources.outputs.base_domain }}',
  RESOURCE_PREFIX: 'RESOURCE_PREFIX: ${{ steps.deploy_resources.outputs.prefix }}',
} as const;

const DEPLOYMENT_IMAGE_RESOLVE_ENV_VARS = [
  'DEPLOYMENT_IMAGE_RESOLVE_REQUEST_TIMEOUT_MS',
  'DEPLOYMENT_IMAGE_RESOLVE_TOTAL_TIMEOUT_MS',
  'DEPLOYMENT_IMAGE_RESOLVE_MAX_FETCH_ATTEMPTS',
  'DEPLOYMENT_IMAGE_RESOLVE_MAX_REDIRECTS',
  'DEPLOYMENT_IMAGE_RESOLVE_TOKEN_RESPONSE_MAX_BYTES',
  'DEPLOYMENT_IMAGE_RESOLVE_MAX_CONCURRENT_FETCHES',
  'DEPLOYMENT_IMAGE_RESOLVE_MAX_SERVICES',
] as const;

const ACP_INTERACTION_ENV_VARS = [
  'ACP_INTERACTIONS_ENABLED',
  'ACP_INTERACTION_FORMS_ENABLED',
  'ACP_INTERACTION_URLS_ENABLED',
  'ACP_INTERACTION_URL_DEADLINE_MS',
  'ACP_INTERACTION_URL_MAX_CHARS',
  'ACP_INTERACTION_URL_ELICITATION_ID_MAX_CHARS',
  'ACP_INTERACTION_URL_REDIRECT_DEPTH',
  'ACP_INTERACTION_PERMISSION_TASK_DEADLINE_MS',
  'ACP_INTERACTION_PERMISSION_CONVERSATION_DEADLINE_MS',
  'ACP_INTERACTION_MAX_DEADLINE_MS',
  'ACP_INTERACTION_DEADLINE_MARGIN_MS',
  'ACP_INTERACTION_MAX_PENDING_PER_SESSION',
  'ACP_INTERACTION_REQUEST_MAX_BYTES',
  'ACP_INTERACTION_OPTIONS_MAX_COUNT',
  'ACP_INTERACTION_OPTION_ID_MAX_CHARS',
  'ACP_INTERACTION_OPTION_NAME_MAX_CHARS',
  'ACP_INTERACTION_RUNTIME_RECEIPT_LIMIT',
  'ACP_INTERACTION_RUNTIME_RESPONSE_MAX_BYTES',
  'ACP_INTERACTION_FORM_SCHEMA_MAX_BYTES',
  'ACP_INTERACTION_FORM_SCHEMA_MAX_PROPERTIES',
  'ACP_INTERACTION_FORM_SCHEMA_MAX_ENUM',
  'ACP_INTERACTION_ANSWER_MAX_BYTES',
  'ACP_INTERACTION_ANSWER_STRING_MAX_BYTES',
  'ACP_INTERACTION_RETRY_DELAYS_MS',
  'ACP_INTERACTION_RETRY_STEADY_MS',
  'ACP_INTERACTION_DELIVERY_WINDOW_MS',
  'ACP_INTERACTION_SENSITIVE_PURGE_MS',
  'ACP_INTERACTION_SUMMARY_RETENTION_MS',
  'ACP_INTERACTION_SUMMARY_LAST_SETTLED',
  'ACP_INTERACTION_SNAPSHOT_LAST_SETTLED',
  'ACP_INTERACTION_EXPIRY_BATCH_SIZE',
  'ACP_INTERACTION_OUTBOX_BATCH_SIZE',
  'ACP_INTERACTION_DELIVERY_BATCH_SIZE',
  'ACP_INTERACTION_ALARM_WALL_TIME_MS',
  'ACP_INTERACTION_ALARM_REARM_DELAY_MS',
] as const;

const ARCHIVE_SWEEP_AFFORDABILITY_ENV_VARS = [
  'PROJECT_DATA_ARCHIVE_SWEEP_UNIT_OVERHEAD_PERCENT',
  'PROJECT_DATA_ARCHIVE_SWEEP_FALLTHROUGH_DEPTH',
  'PROJECT_DATA_ARCHIVE_BUDGET_STALL_ALERT_SWEEPS',
] as const;

function stepRunScript(stepName: string): string {
  const block = stepBlock(stepName);
  const runIndex = block.indexOf('        run: |\n');

  expect(runIndex).toBeGreaterThan(-1);

  return block
    .slice(runIndex + '        run: |\n'.length)
    .split('\n')
    .filter((line) => line.startsWith('          ') || line.trim() === '')
    .map((line) => (line.startsWith('          ') ? line.slice('          '.length) : line))
    .join('\n');
}

function runWorkersDevSubdomainStep(httpCode: number): { output: string; status: number } {
  const tmp = mkdtempSync(join(tmpdir(), 'sam-workers-dev-test-'));
  const curlPath = join(tmp, 'curl');

  writeFileSync(
    curlPath,
    `#!/usr/bin/env bash\nprintf 'fake-body\\n%s\\n' "$SAM_FAKE_HTTP_CODE"\n`
  );
  chmodSync(curlPath, 0o755);

  try {
    const output = execFileSync('bash', ['-c', stepRunScript('Ensure workers.dev Subdomain')], {
      cwd: new URL('../..', import.meta.url),
      env: {
        ...process.env,
        PATH: `${tmp}:${process.env.PATH ?? ''}`,
        CF_ACCOUNT_ID: 'account-test',
        CF_API_TOKEN: 'token-test',
        RESOURCE_PREFIX: 'sam-test',
        SAM_FAKE_HTTP_CODE: String(httpCode),
      },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    return { output, status: 0 };
  } catch (error) {
    const execError = error as {
      stdout?: Buffer | string;
      stderr?: Buffer | string;
      status?: number;
    };
    return {
      output: `${execError.stdout?.toString() ?? ''}${execError.stderr?.toString() ?? ''}`,
      status: execError.status ?? 1,
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function runVmAgentArtifactPublication(
  mode: 'identical' | 'mismatch' | 'missing' | 'error',
  legacyMode = mode
): {
  output: string;
  puts: string[];
  status: number;
} {
  const tmp = mkdtempSync(join(tmpdir(), 'sam-agent-artifact-test-'));
  const fakeBin = join(tmp, 'bin');
  const workspace = join(tmp, 'workspace');
  const sourceDir = join(workspace, 'packages', 'vm-agent', 'bin');
  const putLog = join(tmp, 'puts.log');
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(sourceDir, { recursive: true });
  writeFileSync(join(sourceDir, 'vm-agent-linux-amd64'), 'amd64-release');
  writeFileSync(join(sourceDir, 'vm-agent-linux-arm64'), 'arm64-release');

  const pnpmPath = join(fakeBin, 'pnpm');
  writeFileSync(
    pnpmPath,
    `#!/usr/bin/env bash
set -euo pipefail
operation="\${7:?}"
object_path="\${8:?}"
file_path="\${10:?}"
architecture="\${object_path##*-}"
if [ "$operation" = "get" ]; then
  mode="$SAM_FAKE_R2_MODE"
  if [[ "$object_path" != */agents/releases/* ]]; then
    mode="$SAM_FAKE_R2_LEGACY_MODE"
  fi
  case "$mode" in
    identical) cp "$SAM_FAKE_SOURCE_DIR/vm-agent-linux-$architecture" "$file_path" ;;
    mismatch) printf 'different-bytes' > "$file_path" ;;
    missing) echo 'The specified key does not exist.' >&2; exit 1 ;;
    error) echo 'R2 request failed before receiving a response' >&2; exit 1 ;;
  esac
  exit 0
fi
if [ "$operation" = "put" ]; then
  printf '%s\n' "$object_path" >> "$SAM_FAKE_PUT_LOG"
  exit 0
fi
exit 64
`
  );
  chmodSync(pnpmPath, 0o755);

  try {
    const result = spawnSync('bash', [publishVmAgentArtifactsPath], {
      cwd: new URL('../..', import.meta.url),
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
        R2_BUCKET: 'test-assets',
        VM_AGENT_RELEASE: 'a'.repeat(40),
        GITHUB_WORKSPACE: workspace,
        RUNNER_TEMP: tmp,
        SAM_FAKE_R2_MODE: mode,
        SAM_FAKE_R2_LEGACY_MODE: legacyMode,
        SAM_FAKE_SOURCE_DIR: sourceDir,
        SAM_FAKE_PUT_LOG: putLog,
      },
      encoding: 'utf8',
    });
    return {
      output: `${result.stdout}${result.stderr}`,
      puts: existsSync(putLog)
        ? readFileSync(putLog, 'utf8').trim().split('\n').filter(Boolean)
        : [],
      status: result.status ?? 1,
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

describe('deploy reusable workflow', () => {
  it('uses the R2-compatible request checksum mode for every Pulumi state write', () => {
    expect(workflow).toContain("AWS_REQUEST_CHECKSUM_CALCULATION: 'when_supported'");
    expect(workflow).toContain('pulumi/pulumi#24219');
  });

  it('uses the lockfile-pinned Wrangler binary for the Pulumi state bucket preflight', () => {
    const block = stepBlock('Create Pulumi State Bucket \\(if not exists\\)');

    expect(block).toContain(
      'pnpm --filter @simple-agent-manager/api exec wrangler r2 bucket create "$BUCKET_NAME"'
    );
    expect(block).not.toContain('npx wrangler');
  });

  it('behaviorally verifies the checked-out SHA and skip-agent output', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'sam-deploy-sha-'));
    const script = stepRunScript('Resolve and Verify Deployment SHA');

    try {
      execFileSync('git', ['init'], { cwd: tmp });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmp });
      execFileSync('git', ['config', 'user.name', 'SAM Test'], { cwd: tmp });
      writeFileSync(join(tmp, 'file.txt'), 'verified deployment\n');
      // The step resolves the VM-agent release, so the fixture needs both the
      // resolver and an agent commit for it to find.
      mkdirSync(join(tmp, 'scripts', 'deploy'), { recursive: true });
      writeFileSync(
        join(tmp, 'scripts', 'deploy', 'resolve-vm-agent-release.sh'),
        readFileSync(resolveVmAgentReleasePath, 'utf8')
      );
      mkdirSync(join(tmp, 'packages', 'vm-agent'), { recursive: true });
      writeFileSync(join(tmp, 'packages', 'vm-agent', 'main.go'), 'package main\n');
      execFileSync('git', ['add', '.'], { cwd: tmp });
      execFileSync('git', ['commit', '-m', 'test commit'], { cwd: tmp });
      const head = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: tmp,
        encoding: 'utf8',
      }).trim();

      const normalOutput = join(tmp, 'normal-output.txt');
      const normal = spawnSync('bash', ['-c', script], {
        cwd: tmp,
        env: {
          ...process.env,
          EXPECTED_DEPLOY_SHA: head,
          SKIP_AGENT: 'false',
          GITHUB_OUTPUT: normalOutput,
        },
        encoding: 'utf8',
      });
      expect(normal.status).toBe(0);
      expect(readFileSync(normalOutput, 'utf8')).toContain(`value=${head}`);
      const release = releaseOf(tmp, head).release;
      expect(readFileSync(normalOutput, 'utf8')).toContain(`agent_version=${release}`);
      expect(release).not.toBe(head);

      const skippedOutput = join(tmp, 'skipped-output.txt');
      const skipped = spawnSync('bash', ['-c', script], {
        cwd: tmp,
        env: {
          ...process.env,
          EXPECTED_DEPLOY_SHA: head,
          SKIP_AGENT: 'true',
          GITHUB_OUTPUT: skippedOutput,
        },
        encoding: 'utf8',
      });
      expect(skipped.status).toBe(0);
      expect(readFileSync(skippedOutput, 'utf8')).toContain(`value=${head}`);
      expect(readFileSync(skippedOutput, 'utf8')).toMatch(/agent_version=\n/);

      const mismatch = spawnSync('bash', ['-c', script], {
        cwd: tmp,
        env: {
          ...process.env,
          EXPECTED_DEPLOY_SHA: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          SKIP_AGENT: 'false',
          GITHUB_OUTPUT: join(tmp, 'mismatch-output.txt'),
        },
        encoding: 'utf8',
      });
      expect(mismatch.status).toBe(1);
      expect(mismatch.stdout).toContain('does not match verified deployment SHA');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // Main CI 49488184552 measured 8.548s (mode/path) and 13.375s (compiler floor).
  // These run many real git/shell processes; 30s gives >2x the observed loaded maximum.
  describe('VM-agent release identity', { timeout: 30_000 }, () => {
    it('keeps the release stable across a deploy that does not touch the agent', () => {
      withAgentReleaseRepo((repo) => {
        // The incident: every deploy rotated VM_AGENT_REQUIRED_VERSION, and
        // isNodeAgentVersionCompatible compares for exact equality, so a
        // Worker-only deploy made every running node ineligible for reuse.
        const workerOnly = releaseOf(repo.directory, repo.workerOnlyCommit).release;
        expect(workerOnly).toBe(releaseOf(repo.directory, repo.latestAgentCommit).release);
        // A content hash, never a commit ID: no fallback to the deploy commit or any other.
        expect(allCommits(repo.directory)).not.toContain(workerOnly);
      });
    });

    it.each([
      ['a rule/doc commit inside the agent directory', 'agentDocsCommit' as const],
      ['a test-only commit', 'agentTestOnlyCommit' as const],
    ])('does not rotate the release for %s', (_label, key) => {
      // Found in review, against this repo's own history: commit df8e03ee7 changed
      // ONLY packages/vm-agent/.claude/rules/54-vm-agent-rollout-compatibility.md
      // and the prefix-only pathspec treated it as a new agent release, which would
      // have evicted the whole pool for a documentation edit.
      withAgentReleaseRepo((repo) => {
        expect(releaseOf(repo.directory, repo[key]).release).toBe(
          releaseOf(repo.directory, repo.latestAgentCommit).release
        );
      });
    });

    it('rotates the release for a deploy that does touch the agent', () => {
      withAgentReleaseRepo((repo) => {
        // Discriminating control: without this the suite would pass with the
        // release pinned to a constant.
        expect(releaseOf(repo.directory, repo.firstAgentCommit).release).not.toBe(
          releaseOf(repo.directory, repo.latestAgentCommit).release
        );
      });
    });

    it('rotates the release when only a file mode or a path changes', () => {
      withAgentReleaseRepo((repo) => {
        const git = (...args: string[]) =>
          execFileSync('git', args, { cwd: repo.directory, encoding: 'utf8' }).trim();
        const before = releaseOf(repo.directory, repo.workerOnlyCommit).release;
        // Same bytes, executable bit set: a script the build runs can change behaviour.
        git('update-index', '--chmod=+x', 'packages/vm-agent/main.go');
        git('commit', '-m', 'mode only');
        const modeOnly = releaseOf(repo.directory, git('rev-parse', 'HEAD')).release;
        expect(modeOnly).not.toBe(before);
        // Same bytes, new path: Go packages are directories.
        git('mv', 'packages/vm-agent/main.go', 'packages/vm-agent/cmd.go');
        git('commit', '-m', 'rename only');
        expect(releaseOf(repo.directory, git('rev-parse', 'HEAD')).release).not.toBe(modeOnly);
      });
    });

    it('rotates immutable artifact identity when only the module compiler floor changes', () => {
      withAgentReleaseRepo((repo) => {
        const git = (...args: string[]) =>
          execFileSync('git', args, { cwd: repo.directory, encoding: 'utf8' }).trim();
        const module = join(repo.directory, 'packages/vm-agent/go.mod');
        writeFileSync(module, 'module example.test/agent\n\ngo 1.26.11\n');
        git('add', '.');
        git('commit', '-m', 'record previous compiler floor');
        const previous = git('rev-parse', 'HEAD');
        writeFileSync(module, 'module example.test/agent\n\ngo 1.26.12\n');
        git('add', '.');
        git('commit', '-m', 'security compiler patch');
        const patched = git('rev-parse', 'HEAD');
        expect(releaseOf(repo.directory, patched).release).not.toBe(
          releaseOf(repo.directory, previous).release
        );
      });
    });

    it('emits a constant build date so identical agents rebuild identically', () => {
      withAgentReleaseRepo((repo) => {
        // publish-vm-agent-artifacts.sh refuses to overwrite an immutable release
        // key whose bytes differ, and BUILD_DATE is baked into the binary. Content
        // has no date, so every release uses the one the agent reports when unset.
        for (const sha of [repo.firstAgentCommit, repo.workerOnlyCommit]) {
          expect(releaseOf(repo.directory, sha).build_date).toBe('unknown');
        }
      });
    });

    it('gives a shallow or blob-less clone the release of a full clone', () => {
      withAgentReleaseRepo((repo) => {
        const full = releaseOf(repo.directory, repo.workerOnlyCommit).release;
        // A file:// server ignores --filter unless it allows filters.
        execFileSync('git', ['config', 'uploadpack.allowFilter', 'true'], { cwd: repo.directory });
        for (const flags of [
          ['--depth', '1'],
          ['--filter=blob:none', '--no-checkout'],
        ]) {
          const clone = mkdtempSync(join(tmpdir(), 'sam-agent-release-clone-'));
          try {
            execFileSync('git', ['clone', '-q', ...flags, `file://${repo.directory}`, clone]);
            const head = execFileSync('git', ['rev-parse', 'HEAD'], {
              cwd: clone,
              encoding: 'utf8',
            }).trim();
            if (flags[0] !== '--depth') {
              // Blobs really are absent: the resolver must not need them.
              expect(
                execFileSync('git', ['config', 'remote.origin.partialclonefilter'], {
                  cwd: clone,
                  encoding: 'utf8',
                }).trim()
              ).toBe('blob:none');
            } else {
              expect(
                execFileSync('git', ['rev-parse', '--is-shallow-repository'], {
                  cwd: clone,
                  encoding: 'utf8',
                }).trim()
              ).toBe('true');
            }
            // Run the resolver under test, not the copy committed in the fixture.
            const result = spawnSync('bash', [resolveVmAgentReleasePath, head], {
              cwd: clone,
              encoding: 'utf8',
            });
            expect(result.status, `${flags.join(' ')}: ${result.stderr}`).toBe(0);
            expect(releaseFieldsFrom(result.stdout).release, flags.join(' ')).toBe(full);
          } finally {
            rmSync(clone, { recursive: true, force: true });
          }
        }
      });
    });

    it('keeps the release across a history rewrite with identical content', () => {
      withAgentReleaseRepo((repo) => {
        // A fresh root commit holding the same tree, by another author at another
        // time: every commit ID changes, the agent does not.
        const git = (...args: string[]) =>
          execFileSync('git', args, {
            cwd: repo.directory,
            encoding: 'utf8',
            env: {
              ...process.env,
              GIT_AUTHOR_NAME: 'Rewriter',
              GIT_AUTHOR_EMAIL: 'rewriter@example.com',
              GIT_AUTHOR_DATE: '2030-01-01T00:00:00Z',
              GIT_COMMITTER_NAME: 'Rewriter',
              GIT_COMMITTER_EMAIL: 'rewriter@example.com',
              GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z',
            },
          }).trim();
        const rewritten = git('commit-tree', `${repo.workerOnlyCommit}^{tree}`, '-m', 'new root');
        expect(rewritten).not.toBe(repo.workerOnlyCommit);
        expect(releaseOf(repo.directory, rewritten).release).toBe(
          releaseOf(repo.directory, repo.workerOnlyCommit).release
        );
      });
    });

    it('ignores git configuration, including how non-ASCII paths are quoted', () => {
      withAgentReleaseRepo((repo) => {
        // core.quotePath changes how plumbing prints a non-ASCII path unless -z is used.
        writeFileSync(
          join(repo.directory, 'packages/vm-agent/internal/acp/hôte.go'),
          'package acp\n'
        );
        execFileSync('git', ['add', '.'], { cwd: repo.directory });
        execFileSync('git', ['commit', '-q', '-m', 'non-ASCII input'], { cwd: repo.directory });
        const head = execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: repo.directory,
          encoding: 'utf8',
        }).trim();
        const plain = releaseOf(repo.directory, head).release;
        const result = spawnSync('bash', [resolveVmAgentReleasePath, head], {
          cwd: repo.directory,
          encoding: 'utf8',
          env: {
            ...process.env,
            GIT_CONFIG_COUNT: '3',
            GIT_CONFIG_KEY_0: 'core.quotePath',
            GIT_CONFIG_VALUE_0: 'false',
            GIT_CONFIG_KEY_1: 'core.autocrlf',
            GIT_CONFIG_VALUE_1: 'true',
            GIT_CONFIG_KEY_2: 'core.abbrev',
            GIT_CONFIG_VALUE_2: '8',
          },
        });
        expect(result.status, result.stderr).toBe(0);
        expect(releaseFieldsFrom(result.stdout).release).toBe(plain);
      });
    });

    it('builds the agent with the flags a reused release key requires', () => {
      // Structural check on build configuration, not behaviour. The release key
      // is now content-addressed, so consecutive deploys reuse one key and
      // publish-vm-agent-artifacts.sh refuses a byte mismatch — which takes the
      // whole deploy down, since the upload runs before the Worker is published.
      // Staging run 34597495795 is the proof that this is not theoretical.
      const makefile = readFileSync(
        fileURLToPath(new URL('../../packages/vm-agent/Makefile', import.meta.url)),
        'utf8'
      );
      const goflags = makefile.match(/^GOFLAGS :=.*$/m)?.[0] ?? '';

      expect(goflags).toBeTruthy();
      // Without it, Go embeds the absolute source directory.
      expect(goflags).toContain('-trimpath');
      // Without it, Go stamps vcs.revision — the DEPLOY commit, which the whole
      // point of a content-addressed release is that it differs.
      expect(goflags).toContain('-buildvcs=false');
    });

    it('embeds only reviewed installers, each included as a release input', () => {
      const agentRoot = fileURLToPath(new URL('../../packages/vm-agent', import.meta.url));
      // Match directives only; a comment that mentions go:embed is not an embed.
      const found = spawnSync('grep', ['-rn', '--include=*.go', '^//go:embed', agentRoot], {
        encoding: 'utf8',
      });
      expect(found.status, `grep failed: ${found.stderr}`).toBe(0);
      // New embeds must be reviewed against the release resolver exclusions.
      const embeds = found.stdout
        .trim()
        .split('\n')
        .map((line) => line.replace(`${agentRoot}/`, '').replace(/:\d+:/, ':'))
        // grep walks directories in filesystem order, which differs between machines.
        .sort();
      // All installers live under the agent source path, which the release resolver hashes
      // (it excludes only .claude, AGENTS.md and tests), so editing any rotates the release.
      expect(embeds).toEqual([
        'internal/acp/antigravity.go://go:embed antigravity_install.sh',
        'internal/acp/claude_acp_patch.go://go:embed claude_acp_patch.sh',
        'internal/acp/codex_runtime_distribution.go://go:embed codex_runtime_installer.sh',
        'internal/acp/opencode_install.go://go:embed opencode_install.sh',
      ]);
      withAgentReleaseRepo((repo) => {
        const seen = [releaseOf(repo.directory, repo.workerOnlyCommit).release];
        for (const installer of [
          'codex_runtime_installer.sh',
          'opencode_install.sh',
          'antigravity_install.sh',
          'claude_acp_patch.sh',
        ]) {
          const path = join(repo.directory, 'packages/vm-agent/internal/acp', installer);
          writeFileSync(path, '#!/bin/bash\necho installer-v2\n');
          execFileSync('git', ['add', '.'], { cwd: repo.directory });
          execFileSync('git', ['commit', '-m', `embedded installer change: ${installer}`], {
            cwd: repo.directory,
          });
          const head = execFileSync('git', ['rev-parse', 'HEAD'], {
            cwd: repo.directory,
            encoding: 'utf8',
          }).trim();
          const release = releaseOf(repo.directory, head).release;
          expect(seen, installer).not.toContain(release);
          seen.push(release);
        }
      });
    });

    it('fails closed when the commit has no agent build inputs', () => {
      withRepoLackingAgentInputs((directory, head) => {
        const result = runReleaseResolver(directory, head);
        expect(result.status).not.toBe(0);
        expect(result.stdout).not.toContain('release=');
        expect(result.stderr).toContain('has no packages/vm-agent build inputs');
      });
    });

    it('fails closed when the deploy commit is not in the repository', () => {
      withAgentReleaseRepo((repo) => {
        const result = runReleaseResolver(repo.directory, 'b'.repeat(40));
        expect(result.status).not.toBe(0);
        expect(result.stdout).not.toContain('release=');
        expect(result.stderr).toContain('is not a commit');
      });
    });

    it('fails closed when only excluded paths exist', () => {
      withAgentReleaseRepo((repo) => {
        const git = (...args: string[]) =>
          execFileSync('git', args, { cwd: repo.directory, encoding: 'utf8' }).trim();
        // Leaves only .claude/ and *_test.go under the agent: nothing that builds.
        git('rm', '-q', 'packages/vm-agent/main.go');
        git('commit', '-m', 'only excluded paths remain');
        const result = runReleaseResolver(repo.directory, git('rev-parse', 'HEAD'));
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain('has no packages/vm-agent build inputs');
      });
    });

    it('aborts the deploy step when the release cannot be resolved', () => {
      // The resolver is invoked from the step, so the step — not just the script
      // — must fail. A step that swallowed the error would fall through with an
      // empty agent_version and silently disable rollout gating.
      const script = stepRunScript('Resolve and Verify Deployment SHA');
      withRepoLackingAgentInputs((directory, head) => {
        const outputPath = join(directory, 'output.txt');

        const result = spawnSync('bash', ['-c', script], {
          cwd: directory,
          env: {
            ...process.env,
            EXPECTED_DEPLOY_SHA: head,
            SKIP_AGENT: 'false',
            GITHUB_OUTPUT: outputPath,
          },
          encoding: 'utf8',
        });

        expect(result.status).not.toBe(0);
        expect(readFileSync(outputPath, 'utf8')).not.toContain('agent_version=');
        // Pin WHICH guard fired: a regression in the earlier deploy-SHA equality
        // check produces an identical exit code and an identical absent
        // agent_version, and would leave this test green while proving nothing
        // about resolver-failure propagation.
        expect(readFileSync(outputPath, 'utf8')).toContain(`value=${head}`);
        expect(`${result.stdout}${result.stderr}`).toContain(
          'Could not resolve the VM-agent release'
        );
      });
    });

    it('resolves the release through the real deploy step, and still blanks it for skip_agent', () => {
      const script = stepRunScript('Resolve and Verify Deployment SHA');
      withAgentReleaseRepo((repo) => {
        const outputPath = join(repo.directory, 'step-output.txt');
        const normal = spawnSync('bash', ['-c', script], {
          cwd: repo.directory,
          env: {
            ...process.env,
            EXPECTED_DEPLOY_SHA: repo.workerOnlyCommit,
            SKIP_AGENT: 'false',
            GITHUB_OUTPUT: outputPath,
          },
          encoding: 'utf8',
        });
        expect(normal.status).toBe(0);
        const emitted = releaseFieldsFrom(readFileSync(outputPath, 'utf8'));
        const agentRelease = releaseOf(repo.directory, repo.latestAgentCommit).release;
        expect(emitted.value).toBe(repo.workerOnlyCommit);
        expect(emitted.release).toBe(agentRelease);
        expect(emitted.agent_version).toBe(agentRelease);
        expect(emitted.build_date).toBe('unknown');

        const skippedPath = join(repo.directory, 'skip-output.txt');
        const skipped = spawnSync('bash', ['-c', script], {
          cwd: repo.directory,
          env: {
            ...process.env,
            EXPECTED_DEPLOY_SHA: repo.workerOnlyCommit,
            SKIP_AGENT: 'true',
            GITHUB_OUTPUT: skippedPath,
          },
          encoding: 'utf8',
        });
        expect(skipped.status).toBe(0);
        const skippedFields = releaseFieldsFrom(readFileSync(skippedPath, 'utf8'));
        // skip_agent publishes no binaries, so gating stays disabled — but the
        // release is still emitted for the container artifact, which always runs.
        expect(skippedFields.agent_version).toBe('');
        expect(skippedFields.release).toBe(agentRelease);
      });
    });
  });

  it('runs D1 migrations and integrity checks before serving new API Worker code', () => {
    const migrationsIndex = workflow.indexOf('- name: Run Database Migrations With Safety Gates');
    const bootstrapApiIndex = workflow.indexOf('- name: Bootstrap API Worker');
    const deployApiIndex = workflow.indexOf('- name: Deploy API Worker');

    expect(migrationsIndex).toBeGreaterThan(-1);
    expect(bootstrapApiIndex).toBeGreaterThan(migrationsIndex);
    expect(deployApiIndex).toBeGreaterThan(migrationsIndex);
  });

  it('creates installation identity before config sync and skips mutation on dry runs', () => {
    const pulumiIndex = workflow.indexOf('- name: Pulumi Up');
    const syncIndex = workflow.indexOf('- name: Sync Wrangler Config (API + Tail Worker)');
    const deployIndex = workflow.indexOf('- name: Deploy API Worker');

    expect(pulumiIndex).toBeGreaterThan(-1);
    expect(syncIndex).toBeGreaterThan(pulumiIndex);
    expect(deployIndex).toBeGreaterThan(syncIndex);
    for (const name of [
      'Pulumi Up',
      'Sync Wrangler Config \\(API \\+ Tail Worker\\)',
      'Deploy API Worker',
    ]) {
      // Legacy mutations require both normal execution and the legacy route.
      // Shared-engine runs must never fall through into a second deployment.
      expect(stepBlock(name)).toContain(
        'if: ${{ !inputs.use_shared_engine && (inputs.dry_run != true) }}'
      );
    }
  });

  it('uses the shared D1 migration safety script for main and observability before deploy', () => {
    const block = stepBlock('Run Database Migrations With Safety Gates');

    expect(block).toContain('pnpm tsx ../../scripts/deploy/d1-migration-safety.ts');
    expect(block).toContain('--database=DATABASE:$DB_NAME');
    expect(block).toContain('--database=OBSERVABILITY_DATABASE:$OBS_DB_NAME');
    expect(block).toContain('CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CF_ACCOUNT_ID }}');
    expect(block).toContain(
      'D1_MIGRATION_CHURNING_TABLES: ${{ vars.D1_MIGRATION_CHURNING_TABLES }}'
    );
    expect(block).toContain(
      'D1_MIGRATION_CHURNING_TABLE_MAX_DECREASE_PERCENT: ${{ vars.D1_MIGRATION_CHURNING_TABLE_MAX_DECREASE_PERCENT }}'
    );
  });

  it('passes derived deployment identity through the shared Wrangler config sync env', () => {
    const initialSync = stepBlock('Sync Wrangler Config \\(API \\+ Tail Worker\\)');
    const firstDeployResync = stepBlock('Re-sync Wrangler Config \\(add tail_consumers\\)');

    expect(initialSync).toContain('pnpm tsx scripts/deploy/sync-wrangler-config.ts');
    expect(initialSync).toContain('BASE_DOMAIN: ${{ steps.deploy_resources.outputs.base_domain }}');
    expect(initialSync).toContain('RESOURCE_PREFIX: ${{ steps.deploy_resources.outputs.prefix }}');
    expect(initialSync).toContain(
      'VM_AGENT_REQUIRED_VERSION: ${{ steps.deploy-sha.outputs.agent_version }}'
    );
    expect(initialSync).toContain(
      'ARTIFACTS_BINDING_ENABLED: ${{ vars.ARTIFACTS_BINDING_ENABLED }}'
    );

    expect(firstDeployResync).toContain('pnpm tsx scripts/deploy/sync-wrangler-config.ts');
    expect(firstDeployResync).toContain(
      'BASE_DOMAIN: ${{ steps.deploy_resources.outputs.base_domain }}'
    );
    expect(firstDeployResync).toContain(
      'RESOURCE_PREFIX: ${{ steps.deploy_resources.outputs.prefix }}'
    );
    expect(firstDeployResync).toContain(
      'VM_AGENT_REQUIRED_VERSION: ${{ steps.deploy-sha.outputs.agent_version }}'
    );
    expect(firstDeployResync).toContain(
      'ARTIFACTS_BINDING_ENABLED: ${{ vars.ARTIFACTS_BINDING_ENABLED }}'
    );
  });

  it('uses one complete env mapping for every Wrangler config sync invocation', () => {
    const initialSync = stepBlock('Sync Wrangler Config \\(API \\+ Tail Worker\\)');
    const firstDeployResync = stepBlock('Re-sync Wrangler Config \\(add tail_consumers\\)');

    expect(initialSync).toContain('env:');
    expect(firstDeployResync).toContain('env:');

    for (const mapping of Object.values(DIRECT_SYNC_ENV_MAPPINGS)) {
      expect(initialSync).toContain(mapping);
      expect(firstDeployResync).toContain(mapping);
    }

    for (const envVar of extractOptionalWorkerEnvVars().filter(
      (name) => name !== 'VM_AGENT_REQUIRED_VERSION'
    )) {
      // GitHub reserves GITHUB_* configuration-variable names; the Worker keeps its runtime name.
      const githubVar = envVar.startsWith('GITHUB_TRIGGER_RECOVERY_')
        ? envVar.replace(/^GITHUB_/, 'GH_')
        : envVar;
      const mapping = `${envVar}: \${{ vars.${githubVar} }}`;
      expect(initialSync).toContain(mapping);
      expect(firstDeployResync).toContain(mapping);
    }
  });

  it('configures D1 read replication from Pulumi outputs, without interpolating into run:', () => {
    const step = stepBlock('Configure D1 Read Replication');

    expect(step).toContain('bash scripts/deploy/configure-d1-read-replication.sh');
    expect(step).toContain('CF_API_TOKEN: ${{ secrets.CF_API_TOKEN }}');
    expect(step).toContain('CF_ACCOUNT_ID: ${{ secrets.CF_ACCOUNT_ID }}');
    // Operator override travels through `env:`, never through `run:` — GitHub expands
    // expressions before the shell parses the script (`.claude/rules/02`, workflow input
    // trust boundaries).
    expect(step).toContain('D1_READ_REPLICATION_MODE: ${{ vars.D1_READ_REPLICATION_MODE }}');

    const script = stepRunScript('Configure D1 Read Replication');
    expect(script).not.toMatch(/\$\{\{/);
    expect(script).toContain('set -euo pipefail');
    expect(script).toContain('pulumi stack output d1DatabaseId');
    expect(script).toContain('pulumi stack output observabilityD1DatabaseId');
  });

  it('runs D1 read replication before the API Worker that opens D1 sessions', () => {
    const replicationIndex = workflow.indexOf('- name: Configure D1 Read Replication');
    const deployIndex = workflow.indexOf('- name: Deploy API Worker');

    expect(replicationIndex).toBeGreaterThan(-1);
    expect(deployIndex).toBeGreaterThan(-1);
    expect(replicationIndex).toBeLessThan(deployIndex);
  });

  it('passes documented frontend limits and timing overrides into the web build', () => {
    const build = stepBlock('Build Applications');

    for (const mapping of [
      "VITE_DEBUG_DIAGNOSIS_EVENT_MAX_PAGES: ${{ vars.VITE_DEBUG_DIAGNOSIS_EVENT_MAX_PAGES || '100' }}",
      "VITE_PROJECT_LIST_LIMIT: ${{ vars.VITE_PROJECT_LIST_LIMIT || '50' }}",
      "VITE_PROJECT_POLL_INTERVAL_MS: ${{ vars.VITE_PROJECT_POLL_INTERVAL_MS || '30000' }}",
      "VITE_SIDEBAR_PROJECT_POLL_INTERVAL_MS: ${{ vars.VITE_SIDEBAR_PROJECT_POLL_INTERVAL_MS || '60000' }}",
      "VITE_WORKSPACE_PORTS_POLL_MS: ${{ vars.VITE_WORKSPACE_PORTS_POLL_MS || '10000' }}",
      "VITE_WORKSPACE_PORTS_BACKOFF_MAX_MS: ${{ vars.VITE_WORKSPACE_PORTS_BACKOFF_MAX_MS || '120000' }}",
      "VITE_WORKSPACE_PORTS_FAILURE_BUDGET: ${{ vars.VITE_WORKSPACE_PORTS_FAILURE_BUDGET || '6' }}",
      "VITE_WORKSPACE_PORTS_BACKOFF_JITTER_RATIO: ${{ vars.VITE_WORKSPACE_PORTS_BACKOFF_JITTER_RATIO || '0.2' }}",
      "VITE_WORKSPACE_PORTS_CIRCUIT_RESET_MS: ${{ vars.VITE_WORKSPACE_PORTS_CIRCUIT_RESET_MS || '300000' }}",
      "VITE_PROJECT_PREFETCH_DELAY_MS: ${{ vars.VITE_PROJECT_PREFETCH_DELAY_MS || '120' }}",
      "VITE_BACKGROUND_FETCH_DELAY_MS: ${{ vars.VITE_BACKGROUND_FETCH_DELAY_MS || '150' }}",
      "VITE_ACP_PERMISSION_POLL_MS: ${{ vars.VITE_ACP_PERMISSION_POLL_MS || '2000' }}",
      "VITE_ACP_PERMISSION_RECOVERY_POLL_MS: ${{ vars.VITE_ACP_PERMISSION_RECOVERY_POLL_MS || '30000' }}",
      "VITE_ACP_PERMISSION_QUERY_RETRY_COUNT: ${{ vars.VITE_ACP_PERMISSION_QUERY_RETRY_COUNT || '3' }}",
    ]) {
      expect(build).toContain(mapping);
    }
  });

  it('does not fail preflight when GitHub integration secrets are missing', () => {
    const validationBlock = stepBlock('Check Required Configuration');

    expect(validationBlock).toContain('HAS_GH_WEBHOOK_SECRET');
    expect(validationBlock).toContain('GitHub App/OAuth secrets are incomplete');
    expect(validationBlock).not.toContain('MISSING="$MISSING\\n  - secrets.GH_WEBHOOK_SECRET"');
    expect(validationBlock).not.toContain('MISSING="$MISSING\\n  - secrets.GH_CLIENT_ID"');
  });

  it('uses the derived prefix for AI Gateway creation', () => {
    const block = stepBlock('Configure AI Gateway');

    expect(block).toContain('bash scripts/deploy/configure-ai-gateway.sh');
    expect(block).toContain('AI_GATEWAY_ID: ${{ steps.deploy_resources.outputs.ai_gateway }}');
    expect(block).not.toContain('AI_GATEWAY_ID: sam');
  });

  it('passes optional least-privilege Cloudflare secrets into worker secret configuration', () => {
    const block = stepBlock('Configure Worker Secrets');

    expect(block).toContain('CF_AIG_TOKEN: ${{ secrets.CF_AIG_TOKEN }}');
    expect(block).toContain(
      'DEVCONTAINER_CACHE_CLOUDFLARE_API_TOKEN: ${{ secrets.DEVCONTAINER_CACHE_CLOUDFLARE_API_TOKEN }}'
    );
    expect(block).toContain(
      'DEVCONTAINER_CACHE_CLOUDFLARE_ACCOUNT_ID: ${{ secrets.DEVCONTAINER_CACHE_CLOUDFLARE_ACCOUNT_ID }}'
    );
  });

  it('allows only the intentionally gated Artifacts non-inheritance warning', () => {
    for (const name of ['Bootstrap API Worker', 'Deploy API Worker']) {
      const block = stepBlock(name);

      expect(block).toContain('NON_ARTIFACTS_BINDING_WARNINGS=');
      expect(block).toContain('"artifacts" exists at the top level');
      expect(block).toContain('ARTIFACTS_BINDING_ENABLED: ${{ vars.ARTIFACTS_BINDING_ENABLED }}');
      expect(block).toContain('Wrangler detected non-inherited bindings');
    }
  });

  it('builds and versions the container vm-agent before Wrangler deploy', () => {
    const prepare = stepBlock('Prepare Versioned VM Agent Container Artifact');
    const prepareIndex = workflow.indexOf('- name: Prepare Versioned VM Agent Container Artifact');
    const deployIndex = workflow.indexOf('- name: Deploy API Worker');
    const goSetupIndex = workflow.indexOf('- name: Setup Go for Container Runtime');

    expect(prepare).toContain('make -C packages/vm-agent prepare-container');
    expect(prepare).toContain('VERSION="$VM_AGENT_RELEASE"');
    expect(prepare).toContain('VM_AGENT_RELEASE: ${{ steps.deploy-sha.outputs.release }}');
    expect(prepare).toContain('VM_AGENT_BUILD_DATE: ${{ steps.deploy-sha.outputs.build_date }}');
    expect(prepare).toContain('vm-agent-version.json');
    expect(prepare).not.toContain('secrets.');
    expect(prepareIndex).toBeGreaterThan(-1);
    expect(prepareIndex).toBeLessThan(deployIndex);
    // Go must be set up before the container artifact is built, otherwise the
    // `make prepare-container` (and the later `build-all`) steps fail at runtime.
    expect(goSetupIndex).toBeGreaterThan(-1);
    expect(goSetupIndex).toBeLessThan(prepareIndex);
  });

  it('gives runtime publication access to the Pulumi state backend before Worker publication', () => {
    const publish = stepBlock('Publish Pinned Codex Runtime');
    expect(publish).toContain('pulumi stack output r2Name');
    expect(publish).toContain('AWS_ACCESS_KEY_ID: ${{ secrets.R2_ACCESS_KEY_ID }}');
    expect(publish).toContain('AWS_SECRET_ACCESS_KEY: ${{ secrets.R2_SECRET_ACCESS_KEY }}');
    expect(publish).toContain('PULUMI_CONFIG_PASSPHRASE: ${{ secrets.PULUMI_CONFIG_PASSPHRASE }}');
    expect(workflow.indexOf('- name: Publish Pinned Codex Runtime')).toBeLessThan(
      workflow.indexOf('- name: Bootstrap API Worker')
    );
  });

  it('uploads the matching VM agent binaries before the API requires that build', () => {
    const buildIndex = workflow.indexOf('- name: Build VM Agent');
    const uploadIndex = workflow.indexOf('- name: Upload VM Agent Binaries');
    const deployIndex = workflow.indexOf('- name: Deploy API Worker');
    const upload = stepBlock('Upload VM Agent Binaries');

    expect(buildIndex).toBeGreaterThan(-1);
    expect(uploadIndex).toBeGreaterThan(buildIndex);
    expect(uploadIndex).toBeLessThan(deployIndex);
    expect(upload).toContain('bash ../scripts/deploy/publish-vm-agent-artifacts.sh');
    expect(publishVmAgentArtifacts).toContain(
      'local object_path="$R2_BUCKET/agents/releases/$VM_AGENT_RELEASE/vm-agent-linux-$architecture"'
    );
    expect(publishVmAgentArtifacts).toContain('publish_agent_artifact amd64');
    expect(publishVmAgentArtifacts).toContain('publish_agent_artifact arm64');
    expect(upload).toContain('VM_AGENT_RELEASE: ${{ steps.deploy-sha.outputs.release }}');
    expect(upload).not.toContain('$R2_BUCKET/agents/vm-agent-linux-amd64');
  });

  it('publishes established Worker code only after the single secret revision', () => {
    const firstDeploy = stepBlock('Check First Deploy Status');
    const bootstrap = stepBlock('Bootstrap API Worker');
    const tailConsumerRedeploy = stepBlock('Re-deploy API Worker \\(with tail_consumers\\)');
    const configureSecretsIndex = workflow.indexOf('- name: Configure Worker Secrets');
    const deployIndex = workflow.indexOf('- name: Deploy API Worker');

    expect(bootstrap).toContain("steps.first_deploy.outputs.is_first == 'true'");
    expect(firstDeploy).toMatch(
      /if \[ -f \.wrangler\/api-worker-first-deploy \]; then\s+echo "is_first=true"/
    );
    expect(firstDeploy).toMatch(
      /if \[ -f \.wrangler\/tail-worker-first-deploy \]; then\s+echo "needs_tail_sync=true"/
    );
    expect(stepBlock('Re-sync Wrangler Config \\(add tail_consumers\\)')).toContain(
      "steps.first_deploy.outputs.needs_tail_sync == 'true'"
    );
    expect(tailConsumerRedeploy).toContain("steps.first_deploy.outputs.is_first == 'true'");
    expect(configureSecretsIndex).toBeGreaterThan(-1);
    expect(deployIndex).toBeGreaterThan(configureSecretsIndex);
    expect(workflow.match(/ {6}- name: Deploy API Worker\n/g)).toHaveLength(1);
  });

  it('forwards the cf-container clone/create tunables into the wrangler config sync env', () => {
    const sync = stepBlock('Sync Wrangler Config \\(API \\+ Tail Worker\\)');

    // These operator overrides only reach the deployed Worker if the sync step
    // copies them from GitHub Environment vars into process.env for
    // sync-wrangler-config.ts (see the 2026-07-19 instant-container incident).
    expect(sync).toContain(
      'CF_CONTAINER_CREATE_WORKSPACE_TIMEOUT_MS: ${{ vars.CF_CONTAINER_CREATE_WORKSPACE_TIMEOUT_MS }}'
    );
    expect(sync).toContain('CF_CONTAINER_CLONE_FILTER: ${{ vars.CF_CONTAINER_CLONE_FILTER }}');
    for (const name of [
      'DEPLOYMENT_DEFAULT_CPU_LIMIT_MILLIS',
      'DEPLOYMENT_DEFAULT_MEMORY_LIMIT_MB',
      'DEPLOYMENT_DEFAULT_ROOT_DISK_MB',
    ]) {
      expect(sync).toContain(name + ': ${{ vars.' + name + ' }}');
    }
    expect(sync).toContain(
      'PLATFORM_FEEDBACK_PROJECT_ID: ${{ vars.PLATFORM_FEEDBACK_PROJECT_ID }}'
    );
    for (const name of [
      'ACP_ACTIVITY_ADMISSION_ENABLED',
      'ACP_ACTIVITY_COALESCE_WINDOW_MS',
      'ACP_ACTIVITY_COALESCE_TTL_MS',
      'ACP_ACTIVITY_COALESCE_MAX_PENDING',
      'ACP_ACTIVITY_BINDING_CACHE_TTL_MS',
      'ACP_ACTIVITY_BINDING_CACHE_MAX_ENTRIES',
    ]) {
      expect(sync).toContain(name + ': ${{ vars.' + name + ' }}');
    }
    for (const name of [
      'REPORT_ISSUE_TITLE_MAX_LENGTH',
      'REPORT_ISSUE_DESCRIPTION_MAX_LENGTH',
      'REPORT_ISSUE_CONTENT_MAX_LENGTH',
      'RATE_LIMIT_REPORT_ISSUE_POST',
    ]) {
      expect(sync).toContain(name + ': ${{ vars.' + name + ' }}');
    }
    for (const name of [
      'DEBUG_AGENT_MODEL',
      'DEBUG_AGENT_MAX_TURNS',
      'DEBUG_AGENT_RUN_TOKEN_LIMIT',
      'DEBUG_AGENT_MODEL_OUTPUT_TOKENS',
      'DEBUG_AGENT_DAILY_TOKEN_LIMIT',
      'DEBUG_AGENT_TOOL_RESULT_LIMIT',
      'DEBUG_AGENT_TOOL_RESULT_BYTES',
      'DEBUG_AGENT_MAX_WINDOW_HOURS',
      'DEBUG_AGENT_TIMEOUT_MS',
      'DEBUG_AGENT_HARD_DEADLINE_MS',
      'DEBUG_AGENT_STALE_HEARTBEAT_MS',
      'DEBUG_AGENT_RETRY_BASE_DELAY_MS',
      'DEBUG_AGENT_RETRY_MAX_DELAY_MS',
      'DEBUG_AGENT_STEP_MAX_RETRIES',
    ]) {
      expect(sync).toContain(name + ': ${{ vars.' + name + ' }}');
    }
    for (const name of [
      'PLATFORM_FEEDBACK_TRIAGE_WINDOW_MINUTES',
      'PLATFORM_FEEDBACK_TRIAGE_ERROR_LIMIT',
      'PLATFORM_FEEDBACK_TRIAGE_GROUP_LIMIT',
      'PLATFORM_FEEDBACK_TRIAGE_EVIDENCE_LIMIT',
      'PLATFORM_FEEDBACK_TRIAGE_CLAIM_TTL_MS',
      'PLATFORM_FEEDBACK_TRIAGE_MAX_FAILURES',
      'PLATFORM_FEEDBACK_TRIAGE_FAILURE_REASON_MAX_LENGTH',
      'PLATFORM_FEEDBACK_TRIAGE_BUDGET_DEFER_MS',
      'PLATFORM_FEEDBACK_INCIDENT_DISPATCH_LEASE_TTL_MS',
      'PLATFORM_FEEDBACK_INCIDENT_AGENT_LEASE_TTL_MS',
      'PLATFORM_FEEDBACK_INCIDENT_MAX_DISPATCH_ATTEMPTS',
      'PLATFORM_FEEDBACK_INCIDENT_REOPEN_COOLDOWN_MS',
      'PLATFORM_FEEDBACK_INCIDENT_RECLAIM_LIMIT',
      'PLATFORM_FEEDBACK_INCIDENT_MAX_AGE_MS',
      'PLATFORM_FEEDBACK_INCIDENT_STALE_SINGLETON_MAX_AGE_MS',
      'PLATFORM_FEEDBACK_INCIDENT_STALE_SINGLETON_EXPIRY_BATCH_SIZE',
      'PLATFORM_FEEDBACK_INCIDENT_MIN_DISPATCH_SEVERITY',
      'PLATFORM_FEEDBACK_INCIDENT_MIN_DISPATCH_BATCH_SIZE',
      'PLATFORM_FEEDBACK_INCIDENT_MIN_PENDING_AGE_MS',
      'PLATFORM_FEEDBACK_INCIDENT_DISPATCH_RATE_WINDOW_MS',
      'PLATFORM_FEEDBACK_INCIDENT_MAX_DISPATCHES_PER_TRIGGER_WINDOW',
      'PLATFORM_FEEDBACK_INCIDENT_TRIGGER_LIMIT',
      'PLATFORM_FEEDBACK_INCIDENT_SUMMARY_LIMIT',
      'PLATFORM_FEEDBACK_INCIDENT_EVIDENCE_REF_LIMIT',
      'PLATFORM_FEEDBACK_INCIDENT_EVIDENCE_MAX_BYTES',
      'PLATFORM_FEEDBACK_INCIDENT_RESOLUTION_NOTE_MAX_LENGTH',
      'PLATFORM_FEEDBACK_INCIDENT_AUTO_TRIGGER_ENABLED',
      'PLATFORM_FEEDBACK_INCIDENT_TRIGGER_NAME',
      'PLATFORM_FEEDBACK_INCIDENT_TRIGGER_TEMPLATE',
    ]) {
      expect(sync).toContain(name + ': ${{ vars.' + name + ' }}');
    }
  });

  it('forwards Cloudflare container max-instance overrides into the wrangler config sync env', () => {
    const sync = stepBlock('Sync Wrangler Config \\(API \\+ Tail Worker\\)');

    expect(sync).toContain(
      'SANDBOX_CONTAINER_MAX_INSTANCES: ${{ vars.SANDBOX_CONTAINER_MAX_INSTANCES }}'
    );
    expect(sync).toContain(
      'VM_AGENT_CONTAINER_MAX_INSTANCES: ${{ vars.VM_AGENT_CONTAINER_MAX_INSTANCES }}'
    );
  });

  it('forwards the codex credential-setup tunables into the wrangler config sync env', () => {
    const sync = stepBlock('Sync Wrangler Config \\(API \\+ Tail Worker\\)');

    // Optional capacity and lifecycle tuning still reaches the deployed Worker.
    expect(sync).toContain(
      'MAX_CONCURRENT_SETUP_SESSIONS: ${{ vars.MAX_CONCURRENT_SETUP_SESSIONS }}'
    );
    expect(sync).toContain('SETUP_SESSION_TTL_MS: ${{ vars.SETUP_SESSION_TTL_MS }}');
    expect(sync).toContain(
      'SETUP_SESSION_CAPTURE_POLL_MS: ${{ vars.SETUP_SESSION_CAPTURE_POLL_MS }}'
    );
    expect(sync).toContain(
      'CODEX_DEVICE_AUTH_REQUEST_TIMEOUT_MS: ${{ vars.CODEX_DEVICE_AUTH_REQUEST_TIMEOUT_MS }}'
    );
    expect(sync).toContain(
      'SETUP_SESSION_SWEEP_MAX_CANDIDATES: ${{ vars.SETUP_SESSION_SWEEP_MAX_CANDIDATES }}'
    );
    expect(sync).toContain('POOL_LEASE_BUFFER_MS: ${{ vars.POOL_LEASE_BUFFER_MS }}');
  });

  it('forwards deployment image-resolution limits into every wrangler config sync env', () => {
    const optionalWorkerVars = extractOptionalWorkerEnvVars();
    const syncBlocks = [
      stepBlock('Sync Wrangler Config \\(API \\+ Tail Worker\\)'),
      stepBlock('Re-sync Wrangler Config \\(add tail_consumers\\)'),
    ];

    for (const name of DEPLOYMENT_IMAGE_RESOLVE_ENV_VARS) {
      expect(optionalWorkerVars).toContain(name);
      for (const sync of syncBlocks) {
        expect(sync).toContain(name + ': ${{ vars.' + name + ' }}');
      }
    }
  });

  it('forwards an explicit SAM model override into every config sync', () => {
    expect(extractOptionalWorkerEnvVars()).toContain('SAM_MODEL');
    for (const sync of [
      stepBlock('Sync Wrangler Config \\(API \\+ Tail Worker\\)'),
      stepBlock('Re-sync Wrangler Config \\(add tail_consumers\\)'),
    ]) {
      expect(sync).toContain('SAM_MODEL: ${{ vars.SAM_MODEL }}');
    }
    expect(checkedInDefault('SAM_MODEL')).toBe('@cf/deepseek-ai/deepseek-v4.1-flash-1017');
  });

  it('forwards ACP interaction controls into every wrangler config sync env', () => {
    const optionalWorkerVars = extractOptionalWorkerEnvVars();
    const syncBlocks = [
      stepBlock('Sync Wrangler Config \\(API \\+ Tail Worker\\)'),
      stepBlock('Re-sync Wrangler Config \\(add tail_consumers\\)'),
    ];

    for (const name of ACP_INTERACTION_ENV_VARS) {
      expect(optionalWorkerVars).toContain(name);
      for (const sync of syncBlocks) {
        expect(sync).toContain(name + ': ${{ vars.' + name + ' }}');
      }
    }
    // Off unless a deployment opts in: the code default is "false" (proved by
    // apps/api/tests/unit/config/omitted-worker-var-defaults.test.ts), so wrangler.toml omits the
    // flags and the deploy override report compares an opt-in against that recorded default.
    expect(checkedInDefault('ACP_INTERACTION_FORMS_ENABLED')).toBe('false');
    expect(checkedInDefault('ACP_INTERACTION_URLS_ENABLED')).toBe('false');
  });

  /**
   * A Worker var the code reads but the sync path does not forward is unoverridable in
   * production, silently: the GitHub Environment variable is accepted, the deploy is green,
   * and the deployed value is still the checked-in one. These three govern the archive
   * sweep's candidate ceiling, its fall-through depth and its stall alert — exactly the
   * knobs an operator reaches for when the sweep is misbehaving.
   *
   * They must ALSO have a checked-in value — a top-level `[vars]` entry, or the recorded code
   * default in `OMITTED_WORKER_VAR_DEFAULTS` when wrangler.toml omits them — because
   * `listEnvironmentVarOverrides` only logs an override for a name it can compare against one.
   * Without that, an override of one of these would ship with no line in the deploy log — the
   * `.claude/rules/70` failure mode verbatim.
   */
  it('forwards the archive sweep affordability tunables into every wrangler config sync env', () => {
    const optionalWorkerVars = extractOptionalWorkerEnvVars();
    const syncBlocks = [
      stepBlock('Sync Wrangler Config \\(API \\+ Tail Worker\\)'),
      stepBlock('Re-sync Wrangler Config \\(add tail_consumers\\)'),
    ];

    for (const name of ARCHIVE_SWEEP_AFFORDABILITY_ENV_VARS) {
      expect(optionalWorkerVars).toContain(name);
      expect(checkedInDefault(name), name).toBeDefined();
      for (const sync of syncBlocks) {
        expect(sync).toContain(name + ': ${{ vars.' + name + ' }}');
      }
    }
  });

  it('versions the R2 vm-agent binaries with the same release as the container binary', () => {
    const containerBuild = stepBlock('Prepare Versioned VM Agent Container Artifact');
    const build = stepBlock('Build VM Agent');

    // Both the container-baked binary and the R2-uploaded binaries must report the
    // VM-agent release so a running agent can be correlated to its artifact.
    // BUILD_DATE comes from the same resolver: it is baked into the binary, so taking
    // it from the deployment commit would give two deploys of identical agent source
    // different bytes under one immutable release key.
    for (const block of [containerBuild, build]) {
      expect(block).toContain('VM_AGENT_RELEASE: ${{ steps.deploy-sha.outputs.release }}');
      expect(block).toContain('VM_AGENT_BUILD_DATE: ${{ steps.deploy-sha.outputs.build_date }}');
      expect(block).toContain('BUILD_DATE="$VM_AGENT_BUILD_DATE"');
      expect(block).not.toContain('$DEPLOY_SHA');
    }
    // Linux only: publish-vm-agent-artifacts.sh uploads linux amd64/arm64.
    expect(build).toContain('make -C packages/vm-agent build-linux-amd64 build-linux-arm64');
    expect(build).not.toContain('build-all');
    expect(build).toContain('VERSION="$VM_AGENT_RELEASE"');
  });

  it('resolves container images after their inputs exist and before any API Worker deploy', () => {
    const resolve = stepBlock('Resolve container images');
    const index = (name: string) => workflow.indexOf(`- name: ${name}`);
    expect(resolve).toContain('pnpm tsx scripts/deploy/container-image-reuse.ts');
    expect(resolve).toContain('CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CF_ACCOUNT_ID }}');
    expect(resolve).toContain('API_WORKER_NAME: ${{ steps.deploy_resources.outputs.api_worker }}');
    expect(resolve).toContain('DEPLOY_ENV: ${{ steps.deploy_resources.outputs.environment }}');
    expect(resolve).toContain("vars.CONTAINER_IMAGE_REUSE_ENABLED != 'false'");
    // The vm-agent image copies the prepared artifact, the generated env section
    // must exist, and the build uses the mirror-configured Docker daemon.
    for (const before of [
      'Sync Wrangler Config (API + Tail Worker)',
      'Prepare Versioned VM Agent Container Artifact',
      'Configure Docker Hub cache',
      'Install uv for container image fingerprints',
    ])
      expect(index(before), before).toBeLessThan(index('Resolve container images'));
    // Every Wrangler deploy of the API reads the overridden config; the tail
    // re-sync keeps it through SAM_CONTAINER_IMAGE_OVERRIDES in GITHUB_ENV.
    for (const after of [
      'Bootstrap API Worker',
      'Re-sync Wrangler Config (add tail_consumers)',
      'Re-deploy API Worker (with tail_consumers)',
      'Deploy API Worker',
    ])
      expect(index(after), after).toBeGreaterThan(index('Resolve container images'));
    // The #2722 rollout gate is unchanged around it.
    expect(index('Snapshot container rollout identities')).toBeLessThan(
      index('Resolve container images')
    );
    expect(index('Wait for container rollout completion')).toBeGreaterThan(
      index('Deploy API Worker')
    );
    expect(stepBlock('Wait for container rollout completion')).toContain(
      'if: ${{ inputs.dry_run != true }}'
    );
  });

  it('reuses identical same-SHA artifacts and refuses immutable-key overwrites', () => {
    expect(publishVmAgentArtifacts).toContain('wrangler r2 object get "$object_path"');
    expect(publishVmAgentArtifacts).toContain('source_sha=$(sha256sum "$source_path"');
    expect(publishVmAgentArtifacts).toContain('existing_sha=$(sha256sum "$existing_path"');
    expect(publishVmAgentArtifacts).toContain('if [ "$source_sha" != "$existing_sha" ]');
    expect(publishVmAgentArtifacts).toContain('Refusing to overwrite immutable VM-agent artifact');
    expect(publishVmAgentArtifacts).toContain('The specified key does not exist.');
    expect(publishVmAgentArtifacts).toContain('wrangler r2 object put "$object_path"');
  });

  it('behaviorally reuses byte-identical immutable artifacts without a PUT', () => {
    const result = runVmAgentArtifactPublication('identical');

    expect(result.status).toBe(0);
    expect(result.puts).toEqual([]);
    expect(result.output.match(/Reusing identical immutable VM-agent artifact/g)).toHaveLength(2);
  });

  it('behaviorally rejects a digest mismatch without overwriting R2', () => {
    const result = runVmAgentArtifactPublication('mismatch');

    expect(result.status).toBe(1);
    expect(result.puts).toEqual([]);
    expect(result.output).toContain('Refusing to overwrite immutable VM-agent artifact');
  });

  it('behaviorally fails closed on an unexpected R2 read error', () => {
    const result = runVmAgentArtifactPublication('error');

    expect(result.status).toBe(1);
    expect(result.puts).toEqual([]);
    expect(result.output).toContain('Could not verify whether immutable VM-agent artifact exists');
  });

  it('behaviorally uploads both architectures only after confirmed absence', () => {
    const result = runVmAgentArtifactPublication('missing');

    expect(result.status).toBe(0);
    expect(result.puts).toEqual([
      `test-assets/agents/releases/${'a'.repeat(40)}/vm-agent-linux-amd64`,
      `test-assets/agents/releases/${'a'.repeat(40)}/vm-agent-linux-arm64`,
      'test-assets/agents/vm-agent-linux-amd64',
      'test-assets/agents/vm-agent-linux-arm64',
    ]);
  });

  it('seeds missing legacy downloads when immutable artifacts already exist', () => {
    const result = runVmAgentArtifactPublication('identical', 'missing');

    expect(result.status).toBe(0);
    expect(result.puts).toEqual([
      'test-assets/agents/vm-agent-linux-amd64',
      'test-assets/agents/vm-agent-linux-arm64',
    ]);
  });

  it('preserves different existing legacy bytes for callers on the prior Worker', () => {
    const result = runVmAgentArtifactPublication('identical', 'mismatch');

    expect(result.status).toBe(0);
    expect(result.puts).toEqual([]);
    expect(result.output.match(/Preserving existing legacy VM-agent artifact/g)).toHaveLength(2);
  });

  it('refuses to initialize legacy downloads after an ambiguous read failure', () => {
    const result = runVmAgentArtifactPublication('identical', 'error');

    expect(result.status).toBe(1);
    expect(result.puts).toEqual([]);
  });

  it('continues deployment when workers.dev subdomain setup succeeds', () => {
    const result = runWorkersDevSubdomainStep(200);

    expect(result.status).toBe(0);
    expect(result.output).toContain('workers.dev subdomain ready: sam-test.workers.dev');
  });

  it('continues deployment when workers.dev subdomain is already enabled', () => {
    const result = runWorkersDevSubdomainStep(409);

    expect(result.status).toBe(0);
    expect(result.output).toContain('workers.dev subdomain already configured (OK)');
  });

  it('fails closed when workers.dev subdomain setup fails', () => {
    const result = runWorkersDevSubdomainStep(403);

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      '::error::Failed to set workers.dev subdomain (HTTP 403): fake-body'
    );
    expect(result.output).toContain(
      'Deployment cannot continue because Cloudflare cron triggers require the workers.dev subdomain prerequisite.'
    );
  });
});
