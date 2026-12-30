import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';

import { markdownToMdast, type MdastNode, mdxToMdast } from 'satteri';
import { parse } from 'yaml';

const ci = '.github/workflows/ci.yml';
const reviewWorkflow = '.github/workflows/coderabbit-bot-review.yml';
const browserTests = 'apps/web/tests/playwright/';
const secretScan = 'secret-scan';

// Only jobs that run for ci.yml itself and feed the required gate. Changing
// commands, permissions, filters, actions or the job graph needs staging.
const workflowJobs = [
  'changes',
  secretScan,
  'code-quality',
  'vm-agent-test',
  'vm-agent-reproducible-build',
];

function changedJobs(path: string, before: string, after: string): string[] | null {
  const base = parse(before, { prettyErrors: false });
  const head = parse(after, { prettyErrors: false });
  const dispatch = path === reviewWorkflow;
  if (
    dispatch &&
    (!head.on?.workflow_dispatch || !isDeepStrictEqual(Object.keys(head.on), ['workflow_dispatch']))
  )
    return null;
  const changed: string[] = [];
  for (const id of dispatch ? ['request-review'] : workflowJobs) {
    const job = head?.jobs?.[id];
    const old = base?.jobs?.[id];
    if (!old || !job || isDeepStrictEqual(old, job)) continue;
    const timeout = job['timeout-minutes'];
    if (Number.isSafeInteger(timeout) && timeout > 0) {
      if (Object.hasOwn(old, 'timeout-minutes')) job['timeout-minutes'] = old['timeout-minutes'];
      else delete job['timeout-minutes'];
    }
    if (['ubuntu-latest', 'ubuntu-24.04', 'ubuntu-26.04'].includes(job['runs-on'])) {
      job['runs-on'] = old['runs-on'];
    }
    if (dispatch && !Object.hasOwn(old, 'environment') && job.environment === 'coderabbit-review') {
      delete job.environment;
    }
    changed.push(dispatch ? secretScan : id);
  }
  return changed.length && isDeepStrictEqual(base, head) ? changed : null;
}

// Each entry is an existing CI-only tool and its consuming job(s).
const scripts = new Map<string, string[]>([
  ['scripts/ci/verify-vm-agent-reproducible-build.sh', ['vm-agent-reproducible-build']],
  ['scripts/ci/verify-codex-runtime-image.sh', ['vm-agent-integration']],
  ['scripts/ci/test-machine-tool-update.sh', ['vm-agent-integration']],
  ['scripts/ci/test-devcontainer-volume-mount.sh', ['devcontainer-volume-mount']],
  ['scripts/quality/check-ci-skip-markers.ts', [secretScan]],
  ['scripts/quality/check-agent-context-budget.ts', ['code-quality']],
]);

function testJob(path: string, readHead: (path: string) => string): string | undefined {
  if (/^apps\/api\/tests\/(?:unit|integration)\/.+\.test\.ts$/.test(path)) return 'test-api';
  if (/^apps\/api\/tests\/workers\/.+\.test\.ts$/.test(path)) return 'durable-object-worker-shards';
  if (/^apps\/web\/tests\/(?:unit|integration)\/.+\.test\.tsx?$/.test(path)) return 'test-web';
  if (
    /^packages\/(?:vm-agent|cli)\/(?:[\w-]+\/)*[a-zA-Z0-9][\w-]*_test\.go$/.test(path) &&
    !path.includes('/testdata/') &&
    !path.includes('/_') &&
    !path.includes('/vendor/')
  ) {
    // Only ordinary tests collected by go test on the Ubuntu runner.
    if (
      /_(?:aix|android|darwin|dragonfly|freebsd|illumos|ios|js|netbsd|openbsd|plan9|solaris|wasip1|windows|386|arm\w*|loong64|mips\w*|ppc\w*|riscv64|s390x|wasm)(?:_amd64)?_test\.go$/.test(
        path
      ) ||
      /\/\/\s*(?:go:build|\+build)/.test(readHead(path))
    )
      return;
    return path.startsWith('packages/cli/') ? 'cli-test' : 'vm-agent-test';
  }
  if (/^scripts\/quality\/ci-[\w-]+\.test\.ts$/.test(path)) {
    const steps = parse(readHead(ci)).jobs['code-quality']?.steps ?? [];
    const file = path.slice('scripts/quality/'.length);
    if (
      steps.some(
        ({ run }: { run?: string }) =>
          run?.startsWith('pnpm exec vitest run --config scripts/quality/vitest.config.ts ') &&
          run.split(/\s+/).includes(file)
      )
    )
      return 'code-quality';
  }
  // Validate Deploy Scripts runs the full quality suite, but starts only
  // for specific inputs. Keep these in sync with ci-suite-selection.test.ts.
  if (/^scripts\/quality\/[\w-]+\.test\.ts$/.test(path)) {
    const name = path.slice('scripts/quality/'.length, -'.test.ts'.length);
    if (
      name.startsWith('deploy') ||
      name.startsWith('release') ||
      name.includes('worker-bundle') ||
      ['claude-workflow', 'sync-wrangler-config', 'do-migration-compatibility'].includes(name)
    )
      return 'deploy-scripts';
  }
  if (path.startsWith(browserTests)) {
    const file = path.slice(browserTests.length);
    if (/^(?!staging-)[\w-]+-audit\.spec\.ts$/.test(file)) {
      const skipped = readHead(browserTests + 'visual-audit-quarantine.txt').split(/\r?\n/);
      if (!skipped.some((line) => line.trim() === file)) return 'playwright-visual';
    }
  }
}

// A helper is eligible only alongside a discovered test in its suite.
function fixtureSuite(path: string) {
  if (/^apps\/api\/tests\/workers\/helpers\/.+\.ts$/.test(path))
    return 'durable-object-worker-shards';
  if (/^apps\/api\/tests\/(?:helpers|unit|integration)\/.+\.ts$/.test(path)) return 'test-api';
  if (/^apps\/web\/tests\/helpers\/.+\.tsx?$/.test(path)) return 'test-web';
  if (/^apps\/web\/tests\/playwright\/fixtures\/.+\.ts$/.test(path)) return 'playwright-visual';
}

// Installer copies these assets. Config, build scripts and package inputs
// are intentionally outside the public site allowance.
function publicSite(path: string) {
  return (
    /^apps\/www\/(?:src|tests|public)\//.test(path) &&
    !/^apps\/www\/public\/_/.test(path) &&
    !/^apps\/www\/public\/(?:fonts\/Chillax-Variable\.woff|favicon\.png$|images\/sam-head\.png$)/.test(
      path
    )
  );
}

// Use Astro's parser without evaluating the page. Preserve entire MDX
// subtrees, including component children, independent of source offsets.
function pageInputs(path: string, source: string) {
  const parsePage = path.endsWith('.mdx') ? mdxToMdast : markdownToMdast;
  const tree = parsePage(source, { position: false, features: { directive: true } });
  const inputs: MdastNode[] = [];
  function visit(node: MdastNode) {
    if (node.type === 'html') throw new Error('Raw HTML in content');
    if (
      node.type.startsWith('mdx') ||
      node.type === 'code' || // Includes Mermaid diagrams rendered in the browser.
      node.type === 'yaml' ||
      node.type === 'toml' ||
      'url' in node ||
      node.type.endsWith('Reference') ||
      node.type.endsWith('Directive')
    ) {
      inputs.push(node);
    } else if ('children' in node) {
      node.children.forEach(visit);
    }
  }
  visit(tree);
  return inputs;
}

function publicProse(path: string, before: string, after: string) {
  try {
    return isDeepStrictEqual(pageInputs(path, before), pageInputs(path, after));
  } catch {
    return false;
  }
}

function prose(path: string) {
  return (
    path.endsWith('.md') &&
    ([
      'AGENTS.md',
      'CLAUDE.md',
      'README.md',
      '.github/pull_request_template.md',
      'scripts/quality/staging-video.md',
      'scripts/quality/README.md',
    ].includes(path) ||
      /^(?:docs|specs|tasks|\.claude|\.agents|\.codex|\.agent-instructions)\//.test(path) ||
      /^(?:apps|packages)\/[\w-]+\/AGENTS\.md$/.test(path))
  );
}

function sortedJobs(jobs: Set<string>) {
  return [...jobs].sort((a, b) => a.localeCompare(b, 'en'));
}

// null always means the original, exact-head MP4 path. Diff immutable trees,
// including the deleted source of every move. Never use checkout file contents.
export function proofJobs(
  base: string,
  head: string,
  cwd = process.cwd(),
  reuse = false
): string[] | null {
  const git = (...args: string[]) =>
    execFileSync('/usr/bin/git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  const mergeBases = git('merge-base', '--all', base, head).trim().split('\n');
  const start = mergeBases[0];
  if (!start || mergeBases.length !== 1) return null;
  const blobs = new Map<string, string>();
  function readHead(path: string) {
    const cached = blobs.get(path);
    if (cached !== undefined) return cached;
    const value = git('show', head + ':' + path);
    blobs.set(path, value);
    return value;
  }
  const fields = git(
    'diff',
    '--raw',
    '--ignore-submodules=none',
    '--no-renames',
    '-z',
    start,
    head,
    '--'
  ).split('\0');
  if (fields.pop() !== '' || !fields.length || fields.length % 2)
    throw new Error('Empty or malformed PR diff.');
  const jobs = new Set([secretScan]);
  const fixtures = new Set<string>();
  const collected = new Set<string>();
  let hasDocs = false;
  for (let i = 0; i < fields.length; i += 2) {
    const path = fields[i + 1];
    const meta = fields[i];
    if (!path || !meta) return null;
    if (!/^:(?:100644|100755|000000) (?:100644|100755|000000) \w+ \w+ [AMD]$/.test(meta))
      return null;
    if (!/^[\w./-]+$/.test(path)) return null;
    if (prose(path)) {
      if (reuse && !/^(?:README\.md$|(?:docs|specs|tasks)\/)/.test(path)) return null;
      if (meta.slice(0, 14).includes('100755')) return null;
      hasDocs = true;
      continue;
    }
    if (publicSite(path)) {
      if (reuse) {
        if (
          !/^apps\/www\/src\/content\/(?:docs|blog)\/.+\.mdx?$/.test(path) ||
          meta.slice(0, 14).includes('100755')
        )
          return null;
        const before = meta.endsWith(' A') ? '' : git('show', start + ':' + path);
        const after = meta.endsWith(' D') ? '' : readHead(path);
        if (!publicProse(path, before, after)) return null;
        hasDocs = true;
      }
      jobs.add('workspace-quality-surfaces');
      jobs.add('test-packages');
      continue;
    }
    if (!reuse && (path === ci || path === reviewWorkflow)) {
      if (!meta.endsWith(' M')) return null;
      const changed = changedJobs(path, git('show', start + ':' + path), readHead(path));
      if (!changed) return null;
      for (const job of changed) jobs.add(job);
      continue;
    }
    const consumers = scripts.get(path);
    if (!reuse && consumers && meta.endsWith(' M')) {
      for (const job of consumers) jobs.add(job);
      continue;
    }
    if (meta.endsWith(' D') && path.endsWith('.go')) return null;
    const suite = testJob(path, readHead);
    if (suite) {
      jobs.add(suite);
      if (!meta.endsWith(' D')) collected.add(suite);
      if (suite === 'vm-agent-test') jobs.add('vm-agent-integration');
      continue;
    }
    const fixture = fixtureSuite(path);
    if (!fixture) return null;
    fixtures.add(fixture);
  }
  for (const required of fixtures) if (!collected.has(required)) return null;
  if (hasDocs) git('diff', '--check', start, head, '--', '*.md', '*.mdx');
  return sortedJobs(jobs);
}

// A recording must be from this PR's own history. Check each transition,
// including reverted edits. Clean main merges remain disabled.
export function reuseJobs(
  base: string,
  head: string,
  recorded: string,
  cwd = process.cwd()
): string[] | null {
  const ancestry = execFileSync(
    '/usr/bin/git',
    ['rev-list', '--first-parent', '--parents', head, '^' + base],
    {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  const jobs = new Set<string>();
  for (const line of ancestry.trim().split('\n')) {
    const [commit, parent, merged] = line.split(' ');
    if (commit === recorded) return jobs.size ? sortedJobs(jobs) : null;
    if (!commit || !parent || merged) return null;
    const required = proofJobs(parent, commit, cwd, true);
    if (!required) return null;
    for (const job of required) jobs.add(job);
  }
  return null;
}
