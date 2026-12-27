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
      `case "$1" in append) while [ "$1" != --new_layer ]; do shift; done; cp "$2" "${work}/layer.tar.gz"; echo "${REPOSITORY}@${PUSHED}";; *) echo "sha256:${'9'.repeat(64)}";; esac`
    );
    const digest = await registry.appendFiles(REPOSITORY, BASE, 'inputs-new', files);
    // The digest crane computed, not what the tag names afterwards (the stand-in's other answer).
    expect(digest).toBe(PUSHED);
    expect(calls().filter((line) => line.startsWith('crane'))).toHaveLength(1);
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
    ['no digest comes back', 'echo pushed'],
    ['the digest is of another repository', `echo "registry.cloudflare.com/other@${PUSHED}"`],
  ])('throws when %s, so the caller builds in full', async (_name, body) => {
    tool('crane', body);
    await expect(registry.appendFiles(REPOSITORY, BASE, 'inputs-new', files)).rejects.toThrow();
  });

  const target = { className: 'X', dockerfile: 'Dockerfile.x', repository: 'x' };

  it('builds, pushes and returns the digest Docker pushed', async () => {
    expect(await registry.buildAndPush(target, REPOSITORY, 'inputs-a')).toBe(PUSHED);
    expect(calls().map((line) => line.split(' ').slice(0, 2).join(' '))).toEqual([
      'docker build',
      'docker push',
      'docker image',
    ]);
    expect(calls()[0]).not.toContain('--network');
    expect(calls()[0]).not.toContain('--no-cache');
  });

  it('ignores the layer cache for a fresh build', async () => {
    await registry.buildAndPush(target, REPOSITORY, 'inputs-a', true);
    expect(calls()[0]).toMatch(/^docker build .*--no-cache /);
  });

  it.each([
    ['is there', `echo '{"Descriptor":{"digest":"${PUSHED}"}}'`, true],
    ['is absent', 'echo "manifest unknown" >&2; exit 1', false],
  ])('looks an image up by digest when it %s', async (_name, body, expected) => {
    tool('docker', body);
    expect(await registry.has(REPOSITORY, PUSHED)).toBe(expected);
    expect(calls()).toEqual([`docker manifest inspect -v ${REPOSITORY}@${PUSHED}`]);
  });

  it.each([
    ['refuses', 'echo unauthorized >&2; exit 1'],
    ['answers with another image', `echo '{"Descriptor":{"digest":"${BASE}"}}'`],
  ])('throws when the registry %s', async (_name, body) => {
    tool('docker', body);
    await expect(registry.has(REPOSITORY, PUSHED)).rejects.toThrow();
  });

  it('gives each tool only the deploy credentials it needs', async () => {
    const seen =
      'env | grep -E "^(CLOUDFLARE_API_TOKEN|PULUMI_CONFIG_PASSPHRASE|R2_SECRET)" | cut -d= -f1';
    vi.stubEnv('CLOUDFLARE_API_TOKEN', 'x');
    vi.stubEnv('PULUMI_CONFIG_PASSPHRASE', 'x');
    vi.stubEnv('R2_SECRET_ACCESS_KEY', 'x');
    tool('pnpm', `${seen} > "${work}/pnpm-env"; echo '{"password":"registry-password"}'`);
    tool('docker', `${seen} > "${work}/docker-env"; echo '{"Descriptor":{"digest":"${PUSHED}"}}'`);
    await registry.has(REPOSITORY, PUSHED);
    expect(readFileSync(join(work, 'pnpm-env'), 'utf8')).toBe('CLOUDFLARE_API_TOKEN\n');
    expect(readFileSync(join(work, 'docker-env'), 'utf8')).toBe('');
  });

  it.each([
    ['push', 'docker', () => registry.buildAndPush(target, REPOSITORY, 'inputs-a')],
    ['append', 'crane', () => registry.appendFiles(REPOSITORY, BASE, 'inputs-new', files)],
    ['lookup', 'docker', () => registry.has(REPOSITORY, PUSHED)],
  ])('gives a %s the registry login it needs', async (name, command, use) => {
    // The last call per tool is the one that talks to the registry, bar `docker image inspect`.
    const login = `[ -z "$DOCKER_CONFIG" ] || cp "$DOCKER_CONFIG/config.json" "${work}/login"`;
    const inspect = `case "$1" in image) echo '["${REPOSITORY}@${PUSHED}"]';; manifest) echo '{"Descriptor":{"digest":"${PUSHED}"}}';; append) echo "${REPOSITORY}@${PUSHED}";; esac`;
    tool(command, `${login}\n${inspect}`);
    await use();
    const auth = JSON.parse(readFileSync(join(work, 'login'), 'utf8')).auths[
      'registry.cloudflare.com'
    ].auth;
    expect(Buffer.from(auth, 'base64').toString()).toBe('v1:registry-password');
    const credentials = readFileSync(join(work, 'calls'), 'utf8')
      .split('\n')
      .filter((line) => line.startsWith('pnpm'));
    expect(credentials).toHaveLength(1);
    // Only a write asks for write access.
    expect(credentials[0].includes('--push --pull')).toBe(name !== 'lookup');
    expect(credentials[0]).toContain('--pull');
  });

  it("builds on the host network where the installation builder's Docker has no bridge", async () => {
    vi.stubEnv('WRANGLER_CI_OVERRIDE_NETWORK_MODE_HOST', '1');
    await registry.buildAndPush(target, REPOSITORY, 'inputs-a');
    expect(calls()[0]).toContain('--network host');
  });
});
