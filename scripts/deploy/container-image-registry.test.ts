import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { dockerRegistry } from './container-image-registry';

const REPOSITORY = `registry.cloudflare.com/${'a'.repeat(32)}/sam-api-staging-vmagentcontainer-staging`;
const BASE = `sha256:${'d'.repeat(64)}`;
const PUSHED = `sha256:${'e'.repeat(64)}`;

/** Real processes, real tar; only the registry tools are stand-ins on PATH. */
describe('dockerRegistry', () => {
  let work: string;
  let registry: ReturnType<typeof dockerRegistry>;
  const calls = () =>
    readFileSync(join(work, 'calls'), 'utf8')
      .split('\n')
      .filter((line) => line && !line.startsWith('pnpm'));
  const tool = (name: string, body: string) => {
    const path = join(work, 'bin', name);
    writeFileSync(path, `#!/bin/sh\necho "${name} $*" >> "${work}/calls"\n${body}\n`);
    chmodSync(path, 0o755);
  };

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'sam-registry-test-'));
    mkdirSync(join(work, 'bin'));
    mkdirSync(join(work, 'context/container-artifacts'), { recursive: true });
    // The builder's umask of 077, so the staged modes cannot come from the source files.
    writeFileSync(join(work, 'context/container-artifacts/agent'), 'binary', { mode: 0o700 });
    writeFileSync(join(work, 'context/container-artifacts/agent.json'), '{}', { mode: 0o600 });
    tool('pnpm', `echo '{"username":"v1","password":"registry-password"}'`);
    tool('docker', `case "$1 $2" in "image inspect") echo '["${REPOSITORY}@${PUSHED}"]';; esac`);
    vi.stubEnv('PATH', `${join(work, 'bin')}:${process.env.PATH}`);
    vi.stubEnv('WRANGLER_CI_OVERRIDE_NETWORK_MODE_HOST', undefined);
    registry = dockerRegistry({
      root: work,
      contextDir: join(work, 'context'),
      credentialMinutes: 5,
    });
  });
  afterEach(() => {
    registry.dispose();
    vi.unstubAllEnvs();
    rmSync(work, { recursive: true, force: true });
  });

  const files = [
    { source: 'container-artifacts/agent', destination: '/usr/local/bin/agent', mode: 0o755 },
    { source: 'container-artifacts/agent.json', destination: '/etc/sam/agent.json', mode: 0o644 },
  ];

  it('appends one root-owned layer with only the files, on the digest-pinned base', async () => {
    tool(
      'crane',
      `case "$1" in append) while [ "$1" != --new_layer ]; do shift; done; cp "$2" "${work}/layer.tar.gz";; digest) echo "${PUSHED}";; esac`
    );
    const digest = await registry.appendFiles(REPOSITORY, BASE, 'inputs-new', files);
    expect(digest).toBe(PUSHED);
    expect(calls()[0]).toMatch(
      new RegExp(
        `^crane append --base ${REPOSITORY}@${BASE} --new_layer \\S+ --new_tag ${REPOSITORY}:inputs-new$`
      )
    );
    const listing = execFileSync(
      'tar',
      ['--numeric-owner', '--utc', '-tvzf', join(work, 'layer.tar.gz')],
      { encoding: 'utf8' }
    )
      .trim()
      .split('\n')
      .map((line) => line.replace(/\s+/g, ' '));
    // No directory entries: they would reset the owner and mode of the image's directories.
    expect(listing).toEqual([
      '-rwxr-xr-x 0/0 6 1970-01-01 00:00 usr/local/bin/agent',
      '-rw-r--r-- 0/0 2 1970-01-01 00:00 etc/sam/agent.json',
    ]);
  });

  it.each([
    ['the append fails', 'exit 1'],
    ['no digest comes back', 'case "$1" in digest) echo unknown;; esac'],
  ])('throws when %s, so the caller builds in full', async (_name, body) => {
    tool('crane', body);
    await expect(registry.appendFiles(REPOSITORY, BASE, 'inputs-new', files)).rejects.toThrow();
  });

  const target = { className: 'X', dockerfile: 'Dockerfile.x', repository: 'x' };

  it('names a full build as an append base after pushing it', async () => {
    expect(await registry.buildAndPush(target, REPOSITORY, 'inputs-a', 'layers-b')).toBe(PUSHED);
    expect(calls().map((line) => line.split(' ').slice(0, 2).join(' '))).toEqual([
      'docker build',
      'docker push',
      'docker image',
      'docker tag',
      'docker push',
    ]);
    expect(calls()[0]).not.toContain('--network');
    expect(calls().at(-1)).toBe(`docker push ${REPOSITORY}:layers-b`);
  });

  it('writes no append base for an image without compiled files', async () => {
    await registry.buildAndPush(target, REPOSITORY, 'inputs-a');
    expect(calls().some((line) => line.startsWith('docker tag'))).toBe(false);
  });

  it('keeps the pushed image when only the append base could not be written', async () => {
    tool(
      'docker',
      `case "$1 $2" in "image inspect") echo '["${REPOSITORY}@${PUSHED}"]';; "push ${REPOSITORY}:layers-b") exit 1;; esac`
    );
    expect(await registry.buildAndPush(target, REPOSITORY, 'inputs-a', 'layers-b')).toBe(PUSHED);
  });

  it("builds on the host network where the installation builder's Docker has no bridge", async () => {
    vi.stubEnv('WRANGLER_CI_OVERRIDE_NETWORK_MODE_HOST', '1');
    await registry.buildAndPush(target, REPOSITORY, 'inputs-a');
    expect(calls()[0]).toContain('--network host');
  });
});
