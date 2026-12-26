/**
 * Reports what the deployed API Worker bundle costs every isolate, against
 * `scripts/quality/worker-bundle-budget.json`.
 *
 * Every isolate (each request location, cron run and Durable Object) keeps the whole bundle
 * source in its 128 MB heap and parses it before the first request. V8 stores source as one byte
 * per character, but as two for the WHOLE file when a single character is above U+00FF. The
 * bundle still has some (see the README), so it pays double today: that ceiling is a ratchet
 * towards 0, and memory changes only when it gets there.
 *
 * Usage: pnpm quality:worker-bundle   (build the workspace packages first)
 *   Bundles apps/api exactly as a deploy does (`wrangler deploy --dry-run`, nothing is uploaded).
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface WorkerBundleBudget {
  maxBytes: number;
  maxWideCharacters: number;
}

export interface WorkerBundleReport {
  bytes: number;
  /** Characters above U+00FF. */
  wideCharacters: number;
  /** Bytes V8 needs to hold the source as one string. */
  sourceHeapBytes: number;
  /** ASCII-escaped surroundings of the wide characters, to find the source with. */
  excerpts: string[];
}

const ROOT = resolve(import.meta.dirname, '../..');
const API_DIR = join(ROOT, 'apps/api');
const WRANGLER_BIN = join(API_DIR, 'node_modules/wrangler/bin/wrangler.js');
const BUDGET_PATH = join(ROOT, 'scripts/quality/worker-bundle-budget.json');
const EXCERPT_BEFORE = 50;
const EXCERPT_AFTER = 20;

const escapeNonAscii = (text: string): string =>
  text.replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

export function inspectWorkerBundle(source: string): WorkerBundleReport {
  const excerpts: string[] = [];
  let wideCharacters = 0;
  let excerptEnd = -1;
  for (const { index } of source.matchAll(/[^\u0000-\u00ff]/g)) {
    wideCharacters++;
    if (index < excerptEnd) continue;
    excerptEnd = index + EXCERPT_AFTER;
    excerpts.push(escapeNonAscii(source.slice(Math.max(0, index - EXCERPT_BEFORE), excerptEnd)));
  }
  return {
    bytes: Buffer.byteLength(source),
    wideCharacters,
    sourceHeapBytes: source.length * (wideCharacters > 0 ? 2 : 1),
    excerpts,
  };
}

export function findBudgetViolations(
  report: WorkerBundleReport,
  budget: WorkerBundleBudget
): string[] {
  const violations: string[] = [];
  if (report.bytes > budget.maxBytes) {
    violations.push(
      `bundle is ${report.bytes} bytes, over the ${budget.maxBytes} budget. Check that \`minify\` is on in apps/api/wrangler.toml, then look for a new dependency in the bundle (wrangler --metafile).`
    );
  }
  if (report.wideCharacters > budget.maxWideCharacters) {
    violations.push(
      `bundle has ${report.wideCharacters} characters above U+00FF, over the ${budget.maxWideCharacters} budget. Any above 0 stores the whole bundle at two bytes per character, so the count may only fall. Write them as \\uXXXX: esbuild escapes strings itself but copies regular expressions as written.`
    );
  }
  return violations;
}

export function readWorkerBundleBudget(path = BUDGET_PATH): WorkerBundleBudget {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  const limit = (key: keyof WorkerBundleBudget): number => {
    const value: unknown =
      typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, key) : undefined;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
      throw new Error(`${path}: ${key} must be a non-negative integer`);
    return value;
  };
  return { maxBytes: limit('maxBytes'), maxWideCharacters: limit('maxWideCharacters') };
}

function buildWorkerBundle(): string {
  const outdir = mkdtempSync(join(tmpdir(), 'sam-worker-bundle-'));
  try {
    execFileSync(
      process.execPath,
      // Without --containers-rollout=none a dry run builds the container images.
      [WRANGLER_BIN, 'deploy', '--dry-run', '--containers-rollout=none', '--outdir', outdir],
      {
        cwd: API_DIR,
        env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
        stdio: ['ignore', 'ignore', 'inherit'],
      }
    );
    return readFileSync(join(outdir, 'index.js'), 'utf8');
  } finally {
    rmSync(outdir, { recursive: true, force: true });
  }
}

function main(): void {
  const budget = readWorkerBundleBudget();
  const report = inspectWorkerBundle(buildWorkerBundle());
  console.log(
    `API Worker bundle: ${report.bytes} bytes (budget ${budget.maxBytes}), ` +
      `${report.wideCharacters} characters above U+00FF (budget ${budget.maxWideCharacters}), ` +
      `source held in each isolate: ${(report.sourceHeapBytes / 1e6).toFixed(1)} MB`
  );
  for (const excerpt of report.excerpts) console.log(`  wide: ${excerpt}`);
  const violations = findBudgetViolations(report, budget);
  for (const violation of violations) console.error(`Worker bundle: ${violation}`);
  if (violations.length > 0) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
