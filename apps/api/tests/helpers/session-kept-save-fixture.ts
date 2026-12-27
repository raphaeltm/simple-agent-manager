/**
 * Real pieces for tests of saves kept after a failed restore: an R2 that stores bytes, a KV, real
 * Git checkouts with a save laid out like the VM agent's (`createWIPBundleWithGitState` in
 * `packages/vm-agent/internal/server/session_snapshot_wip.go`), and the agent's upload endpoint.
 * `TestKeptSaveUnpackScriptReadsRealCaptures` (same Go package) runs the unpack script against
 * bundles the agent itself wrote.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'SAM',
  GIT_AUTHOR_EMAIL: 'sam@example.test',
  GIT_COMMITTER_NAME: 'SAM',
  GIT_COMMITTER_EMAIL: 'sam@example.test',
};

export function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync('git', args, { cwd, env: { ...GIT_ENV, ...env }, stdio: 'pipe' })
    .toString()
    .trim();
}

export function runShell(cwd: string, command: string): string {
  return execFileSync('sh', ['-c', command], { cwd, env: GIT_ENV, stdio: 'pipe' }).toString();
}

export class MemoryR2 {
  readonly objects = new Map<string, Buffer>();
  /** Set to make the next delete fail, as an R2 outage would. */
  failDeletes = false;

  async put(key: string, value: string | ArrayBuffer | Uint8Array) {
    this.objects.set(key, Buffer.from(value as string));
    return { key };
  }
  async head(key: string) {
    const body = this.objects.get(key);
    return body ? { key, size: body.length } : null;
  }
  async get(key: string, options?: { range?: { offset: number; length: number } }) {
    const stored = this.objects.get(key);
    if (!stored) return null;
    const range = options?.range;
    const body = range ? stored.subarray(range.offset, range.offset + range.length) : stored;
    return { key, size: stored.length, arrayBuffer: async () => Uint8Array.from(body).buffer };
  }
  async delete(keys: string | string[]) {
    if (this.failDeletes) throw new Error('R2 unavailable');
    for (const key of [keys].flat()) this.objects.delete(key);
  }
}

export class MemoryKV {
  readonly values = new Map<string, string>();
  async get(key: string, type?: unknown) {
    const value = this.values.get(key) ?? null;
    const format = typeof type === 'string' ? type : (type as { type?: string } | undefined)?.type;
    return value !== null && format === 'json' ? JSON.parse(value) : value;
  }
  async put(key: string, value: string) {
    this.values.set(key, value);
  }
  async delete(key: string) {
    this.values.delete(key);
  }
}

export interface CapturedSave {
  baseCommit: string;
  home: Buffer | null;
  wip: Buffer | null;
}

export function createOrigin(root: string): string {
  const origin = join(root, 'origin.git');
  git(root, ['init', '--quiet', '--bare', '--initial-branch=main', origin]);
  const seed = join(root, 'seed');
  git(root, ['clone', '--quiet', origin, seed]);
  writeFileSync(join(seed, 'README.md'), 'published\n');
  writeFileSync(join(seed, 'notes.txt'), 'published notes\n');
  git(seed, ['add', '-A']);
  git(seed, ['commit', '--quiet', '-m', 'published']);
  git(seed, ['push', '--quiet', 'origin', 'HEAD:main']);
  return origin;
}

/** A workspace as provisioning creates it: `<root>/<name>/repo` is a fresh clone. */
export function createCheckout(root: string, origin: string, name: string): string {
  mkdirSync(join(root, name));
  const checkout = join(root, name, 'repo');
  git(root, ['clone', '--quiet', origin, checkout]);
  return checkout;
}

/** Save a checkout as the VM agent does before a sleep. */
export function captureSave(
  root: string,
  checkout: string,
  homeFiles: Record<string, Buffer> | null
): CapturedSave {
  const index = join(root, 'capture-index');
  const env = { GIT_INDEX_FILE: index };
  git(checkout, ['read-tree', 'HEAD'], env);
  git(checkout, ['add', '-A'], env);
  const base = git(checkout, ['rev-parse', 'HEAD']);
  const files = git(
    checkout,
    ['commit-tree', git(checkout, ['write-tree'], env), '-p', base, '-m', 'worktree'],
    {}
  );
  const staged = git(checkout, [
    'commit-tree',
    git(checkout, ['write-tree']),
    '-p',
    base,
    '-m',
    'index',
  ]);
  rmSync(index);
  const prefix = 'refs/sam/session-snapshot/sam-session-wip-1';
  git(checkout, ['update-ref', `${prefix}/worktree`, files]);
  git(checkout, ['update-ref', `${prefix}/index`, staged]);
  const bundle = join(root, 'capture.bundle');
  git(checkout, [
    'bundle',
    'create',
    '--quiet',
    bundle,
    `${prefix}/worktree`,
    `${prefix}/index`,
    '^refs/remotes/origin/main',
  ]);
  const wip = readFileSync(bundle);
  rmSync(bundle);

  let home: Buffer | null = null;
  if (homeFiles) {
    const folder = join(root, 'capture-home');
    for (const [name, body] of Object.entries(homeFiles)) {
      mkdirSync(join(folder, name, '..'), { recursive: true });
      writeFileSync(join(folder, name), body);
    }
    home = execFileSync('tar', ['-C', folder, '-cf', '-', '.'], { maxBuffer: 256 * 1024 * 1024 });
    rmSync(folder, { recursive: true });
  }
  return { baseCommit: base, home, wip };
}

export const sha256 = (body: Buffer) => createHash('sha256').update(body).digest('hex');

/** The agent's upload endpoint: no destination means `.private` beside the checkout. */
export async function receiveUpload(checkout: string, init: RequestInit): Promise<Response> {
  const form = await new Request('http://agent/upload', {
    ...init,
    signal: null,
    duplex: 'half',
  } as RequestInit).formData();
  if (form.get('destination') !== '') throw new Error('expected the default destination');
  const folder = join(checkout, '..', '.private');
  mkdirSync(folder, { recursive: true });
  for (const file of form.getAll('files') as unknown as File[]) {
    if (file.size > 50 * 1024 * 1024) return new Response('file too large', { status: 413 });
    writeFileSync(join(folder, basename(file.name)), Buffer.from(await file.arrayBuffer()));
  }
  return Response.json({ files: [] });
}
