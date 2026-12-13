/**
 * Rejects binary bloat in a pull request.
 *
 * A binary file that a PR adds, or grows, is a finding when:
 *   - it is larger than `maxBytes` (scripts/quality/large-binaries.json), or
 *   - it sits under an `evidencePaths` pattern (screenshots and recordings belong in the
 *     SAM project Library, never in git), at any size.
 * Paths matching `allowedPaths` (brand assets, fonts, test fixtures) are exempt from the size
 * threshold. They never exempt an evidence path: evidence is checked first.
 *
 * "Binary" is git's own classification (`git diff --numstat` reports `-` for both line
 * counts). A rename or copy compares against the source blob, so moving an existing file within
 * the same policy class (evidence, allowed, other) is not growth; moving one into an evidence
 * path, or out of an allowed path, is judged like a new file. Shrinking or deleting is never a
 * finding.
 *
 * Usage: pnpm quality:large-binaries [--base <ref>] [--head <ref>]
 *   Base defaults to origin/$GITHUB_BASE_REF, then origin/main. The range is
 *   merge-base(base, head)..head, so only the PR's own changes are examined.
 *   SAM_LARGE_BINARY_MAX_BYTES overrides maxBytes for one run.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface LargeBinaryPolicy {
  maxBytes: number;
  evidencePaths: string[];
  allowedPaths: string[];
}

export interface BinaryChange {
  path: string;
  /** Source path of a rename or copy; null when the path itself is unchanged or new. */
  oldPath: string | null;
  /** Size of the blob at head. */
  newBytes: number;
  /** Size of the base blob (the rename/copy source for R/C), or null for a new path. */
  oldBytes: number | null;
}

export interface LargeBinaryFinding {
  path: string;
  newBytes: number;
  oldBytes: number | null;
  reason: 'over-threshold' | 'evidence-path';
}

const POLICY_PATH = 'scripts/quality/large-binaries.json';

/** Glob semantics: `**` spans directories, `*` and `?` stay within one segment. */
export function globToRegExp(glob: string): RegExp {
  let pattern = '';
  for (let i = 0; i < glob.length; i++) {
    const char = glob.charAt(i);
    if (glob.startsWith('**/', i)) {
      pattern += '(?:.*/)?';
      i += 2;
    } else if (glob.startsWith('/**', i) && i + 3 === glob.length) {
      pattern += '(?:/.*)?';
      i += 2;
    } else if (glob.startsWith('**', i)) {
      pattern += '.*';
      i += 1;
    } else if (char === '*') pattern += '[^/]*';
    else if (char === '?') pattern += '[^/]';
    else pattern += char.replace(/[.+^${}()|[\]\\]/gu, String.raw`\$&`);
  }
  return new RegExp(`^${pattern}$`, 'u');
}

function matchesAny(path: string, patterns: string[]): boolean {
  return patterns.some((pattern) => globToRegExp(pattern).test(path));
}

export function parsePolicy(raw: unknown, env: NodeJS.ProcessEnv = process.env): LargeBinaryPolicy {
  if (typeof raw !== 'object' || raw === null)
    throw new Error(`${POLICY_PATH}: expected an object`);
  const record = raw as Record<string, unknown>;
  const stringList = (key: string): string[] => {
    const value = record[key];
    if (
      !Array.isArray(value) ||
      !value.every((item) => typeof item === 'string' && item.length > 0)
    ) {
      throw new Error(`${POLICY_PATH}: "${key}" must be a list of non-empty strings`);
    }
    return value as string[];
  };
  const override = env.SAM_LARGE_BINARY_MAX_BYTES;
  const maxBytes = override === undefined || override === '' ? record.maxBytes : Number(override);
  if (typeof maxBytes !== 'number' || !Number.isInteger(maxBytes) || maxBytes <= 0) {
    // Fail closed: an unreadable threshold must not silently disable the check.
    throw new Error(`large-binaries: maxBytes must be a positive integer, got ${String(maxBytes)}`);
  }
  return {
    maxBytes,
    evidencePaths: stringList('evidencePaths'),
    allowedPaths: stringList('allowedPaths'),
  };
}

type PathClass = 'evidence' | 'allowed' | 'other';

// Evidence first: an allowlist glob such as `**/fixtures/**` must not reopen `tasks/`.
function classifyPath(path: string, policy: LargeBinaryPolicy): PathClass {
  if (matchesAny(path, policy.evidencePaths)) return 'evidence';
  if (matchesAny(path, policy.allowedPaths)) return 'allowed';
  return 'other';
}

export function findLargeBinaryViolations(
  changes: BinaryChange[],
  policy: LargeBinaryPolicy
): LargeBinaryFinding[] {
  const findings: LargeBinaryFinding[] = [];
  for (const change of changes) {
    const pathClass = classifyPath(change.path, policy);
    const existedInSameClass =
      change.oldBytes !== null &&
      (change.oldPath === null || classifyPath(change.oldPath, policy) === pathClass);
    if (existedInSameClass && change.newBytes <= (change.oldBytes ?? 0)) continue;
    if (pathClass === 'evidence') {
      findings.push({ ...change, reason: 'evidence-path' });
    } else if (pathClass === 'other' && change.newBytes > policy.maxBytes) {
      findings.push({ ...change, reason: 'over-threshold' });
    }
  }
  return findings;
}

// A fixed path, like the other repository checks, rather than a PATH lookup.
const GIT_BINARY = '/usr/bin/git';

function git(args: string[], cwd: string): string {
  return execFileSync(GIT_BINARY, args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

/**
 * Paths git classifies as binary, from `--numstat -z` output: "<added>\t<deleted>\t<path>\0",
 * or for renames/copies "<added>\t<deleted>\t\0<old>\0<new>\0". Binary files report "-\t-".
 */
export function parseBinaryPaths(numstat: string): Set<string> {
  const binaryPaths = new Set<string>();
  const fields = numstat.split('\0');
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i];
    if (!entry) continue;
    // Only the first two tabs are separators: a path may itself contain tabs.
    const match = /^([^\t]*)\t([^\t]*)\t([\s\S]*)$/.exec(entry);
    if (!match)
      throw new Error(`large-binaries: unexpected numstat entry ${JSON.stringify(entry)}`);
    const [, added, deleted, path] = match;
    let changedPath = path;
    if (path === '') {
      changedPath = fields[i + 2];
      i += 2;
    }
    if (added === '-' && deleted === '-' && changedPath) binaryPaths.add(changedPath);
  }
  return binaryPaths;
}

interface RawEntry {
  kind: string;
  oldSha: string;
  newSha: string;
  path: string;
  oldPath: string | null;
}

/** `--raw -z` output: ":<mode> <mode> <oldsha> <newsha> <status>\0<path>\0[<newpath>\0]". */
export function parseRawEntries(raw: string): RawEntry[] {
  const entries: RawEntry[] = [];
  const fields = raw.split('\0');
  for (let i = 0; i < fields.length; i++) {
    const meta = fields[i];
    if (!meta?.startsWith(':')) continue;
    const [, , oldSha = '', newSha = '', status = ''] = meta.slice(1).split(' ');
    const kind = status.charAt(0);
    const firstPath = fields[i + 1] ?? '';
    i += 1;
    if (kind === 'R' || kind === 'C') {
      entries.push({ kind, oldSha, newSha, path: fields[i + 1] ?? '', oldPath: firstPath });
      i += 1;
    } else {
      entries.push({ kind, oldSha, newSha, path: firstPath, oldPath: null });
    }
  }
  return entries;
}

/** Binary files added, modified, renamed or copied between two commits, with blob sizes. */
export function collectBinaryChanges(cwd: string, base: string, head: string): BinaryChange[] {
  const mergeBase = git(['merge-base', base, head], cwd).trim();
  const range = [mergeBase, head];
  const binaryPaths = parseBinaryPaths(
    git(['diff', '--numstat', '-z', '-M', '-C', '--no-ext-diff', ...range], cwd)
  );
  if (binaryPaths.size === 0) return [];

  const sizes = new Map<string, number>();
  const sizeOf = (sha: string): number => {
    const size = sizes.get(sha) ?? Number(git(['cat-file', '-s', sha], cwd).trim());
    sizes.set(sha, size);
    return size;
  };
  const changes: BinaryChange[] = [];
  const raw = git(
    ['diff', '--raw', '-z', '-M', '-C', '--no-abbrev', '--no-ext-diff', ...range],
    cwd
  );
  for (const entry of parseRawEntries(raw)) {
    if (!binaryPaths.delete(entry.path) || entry.kind === 'D') continue;
    changes.push({
      path: entry.path,
      oldPath: entry.oldPath,
      newBytes: sizeOf(entry.newSha),
      oldBytes: entry.kind === 'A' ? null : sizeOf(entry.oldSha),
    });
  }
  // Fail closed: a binary numstat reported but the raw diff did not would otherwise vanish.
  if (binaryPaths.size > 0) {
    throw new Error(`large-binaries: could not size ${[...binaryPaths].join(', ')}`);
  }
  return changes;
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(2)} MiB`
    : `${Math.round(bytes / 1024)} KiB`;
}

function parseArgs(argv: string[]): { base?: string; head: string } {
  const value = (flag: string) => {
    const index = argv.indexOf(flag);
    return index === -1 ? undefined : argv[index + 1];
  };
  return { base: value('--base'), head: value('--head') ?? 'HEAD' };
}

export function main(argv = process.argv.slice(2), cwd = process.cwd()): number {
  const policy = parsePolicy(JSON.parse(readFileSync(join(cwd, POLICY_PATH), 'utf8')));
  const args = parseArgs(argv);
  const base =
    args.base ??
    (process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : 'origin/main');
  const changes = collectBinaryChanges(cwd, base, args.head);
  const findings = findLargeBinaryViolations(changes, policy);

  console.log(
    `large-binaries: examined ${changes.length} added or changed binary file(s) between ${base} and ${args.head} (threshold ${formatBytes(policy.maxBytes)}).`
  );
  if (findings.length === 0) {
    console.log('large-binaries: no large or evidence binaries added.');
    return 0;
  }
  console.error('large-binaries: these binary files must not be committed:');
  for (const finding of findings) {
    const growth =
      finding.oldBytes === null ? 'added' : `grown from ${formatBytes(finding.oldBytes)}`;
    const why =
      finding.reason === 'evidence-path'
        ? 'evidence path: upload screenshots and recordings to the SAM project Library instead'
        : `over ${formatBytes(policy.maxBytes)}: recompress or resize it (WebP for website images)`;
    console.error(`- ${finding.path} (${formatBytes(finding.newBytes)}, ${growth}): ${why}`);
  }
  console.error(
    `\nIf the file legitimately needs to be a large binary (brand asset, font, test fixture), add its path to "allowedPaths" in ${POLICY_PATH}.`
  );
  return 1;
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
