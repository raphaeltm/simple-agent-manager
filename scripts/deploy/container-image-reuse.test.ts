import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fingerprintInputs, type FingerprintIo } from './container-image-fingerprints';
import { analyzeDockerfile } from './container-image-inputs';
import type { ImageRecords } from './container-image-records';
import {
  applyImageOverrides,
  COMPILED_FILES,
  type ContainerTarget,
  ImageBuildError,
  latestRolloutFailedIn,
  type RegistryIo,
  resolveContainerImage,
  type ResolveDeps,
  summaryMarkdown,
} from './container-image-reuse';

const root = join(import.meta.dirname, '../..');
const ACCOUNT = 'a'.repeat(32);
const REPOSITORY = 'sam-api-staging-vmagentcontainer-staging';
const REGISTRY_REPOSITORY = `registry.cloudflare.com/${ACCOUNT}/${REPOSITORY}`;
const DIGEST = `sha256:${'d'.repeat(64)}`;
const NEW_DIGEST = `sha256:${'e'.repeat(64)}`;
const target: ContainerTarget = {
  className: 'VmAgentContainer',
  dockerfile: 'Dockerfile.vm-agent-container',
  repository: REPOSITORY,
};

/** Upstream state the fake network serves; tests mutate it to model releases. */
interface Upstream {
  aptIndex: Record<string, string>;
  urls: Record<string, string>;
  npm: Record<string, string>;
  pypi: string;
  failing: Set<string>;
  /** Package in every resolved tree that declares an install script. */
  installScriptPackage?: string;
}

function inRelease(hash: string, components: string[]): string {
  return ['SHA256:', ...components.map((c) => ` ${hash} 100 ${c}/binary-amd64/Packages`)].join(
    '\n'
  );
}

function fakeNetwork(upstream: Upstream): FingerprintIo & { npmCalls: string[] } {
  const npmCalls: string[] = [];
  return {
    npmCalls,
    async fetchBytes(url) {
      if (upstream.failing.has('fetch')) throw new Error(`GET ${url} failed`);
      const suite = /\/dists\/([^/]+)\/InRelease$/.exec(url)?.[1];
      if (suite) {
        const components = url.includes('ubuntu')
          ? ['main', 'restricted', 'universe', 'multiverse']
          : ['main'];
        return Buffer.from(inRelease(upstream.aptIndex[suite] ?? 'a'.repeat(64), components));
      }
      return Buffer.from(upstream.urls[url] ?? `body of ${url}`);
    },
    async run(command, args, options) {
      if (upstream.failing.has(command)) throw new Error(`${command} exited 1`);
      if (command === 'npm') {
        const spec = args[1];
        npmCalls.push(`${spec} in ${options.cwd}`);
        writeFileSync(
          join(options.cwd as string, 'package-lock.json'),
          JSON.stringify({
            packages: {
              '': {},
              [`node_modules/${spec}`]: { version: '1.0.0', integrity: `sha512-${spec}` },
              'node_modules/zod': { version: upstream.npm.zod ?? '4.6.7', integrity: 'sha512-zod' },
              ...(upstream.installScriptPackage
                ? {
                    [`node_modules/${upstream.installScriptPackage}`]: {
                      version: '1.0.0',
                      integrity: 'sha512-script',
                      hasInstallScript: true,
                    },
                  }
                : {}),
            },
          })
        );
        return '';
      }
      return upstream.pypi;
    },
  };
}

/** Records as the state bucket keeps them (container-image-records.test.ts covers the signing). */
function fakeRecords() {
  const digests = new Map<string, string>();
  return {
    digests,
    read: vi.fn(
      async (repository: string, name: string) => digests.get(`${repository} ${name}`) ?? null
    ),
    write: vi.fn(async (repository: string, name: string, digest: string) => {
      digests.set(`${repository} ${name}`, digest);
    }),
  } satisfies ImageRecords & { digests: Map<string, string> };
}

describe('resolveContainerImage through the real analysis and fingerprints', () => {
  let context: string;
  let upstream: Upstream;
  let registry: RegistryIo & {
    has: ReturnType<typeof vi.fn>;
    buildAndPush: ReturnType<typeof vi.fn>;
    appendFiles: ReturnType<typeof vi.fn>;
  };
  let published: Set<string>;
  let records: ReturnType<typeof fakeRecords>;
  let appends: number;
  let network: ReturnType<typeof fakeNetwork>;
  let rolloutState: 'completed' | 'failed' | 'unreadable';

  beforeEach(() => {
    context = mkdtempSync(join(tmpdir(), 'sam-image-context-'));
    cpSync(join(root, 'apps/api/Dockerfile.vm-agent-container'), join(context, target.dockerfile));
    mkdirSync(join(context, 'container-artifacts'));
    mkdirSync(join(context, 'container-entrypoints'));
    for (const name of [
      'codex-runtime-linux-amd64.tar.gz',
      'vm-agent-linux-amd64',
      'vm-agent-version.json',
    ])
      writeFileSync(join(context, 'container-artifacts', name), `${name} v1`);
    cpSync(
      join(root, 'packages/vm-agent/internal/acp/opencode_install.sh'),
      join(context, 'container-artifacts/install-opencode.sh')
    );
    cpSync(
      join(root, 'packages/vm-agent/internal/acp/codex_runtime_installer.sh'),
      join(context, 'container-artifacts/install-codex-runtime.sh')
    );
    for (const name of ['patch-acp-amp.py', 'vm-agent-bootstrap.sh'])
      cpSync(
        join(root, 'apps/api/container-entrypoints', name),
        join(context, 'container-entrypoints', name)
      );
    upstream = {
      aptIndex: {},
      urls: {},
      npm: {},
      pypi: 'mistral-vibe==2.25.8\nrich==13.0.0\n',
      failing: new Set(),
    };
    network = fakeNetwork(upstream);
    rolloutState = 'completed';
    // A registry that remembers what was pushed, like the account registry does.
    published = new Set();
    records = fakeRecords();
    appends = 0;
    registry = {
      has: vi.fn(async (_repository: string, digest: string) => published.has(digest)),
      buildAndPush: vi.fn(async () => {
        const digest = published.size ? NEW_DIGEST : DIGEST;
        published.add(digest);
        return digest;
      }),
      appendFiles: vi.fn(async () => {
        const digest = `sha256:${String(++appends).repeat(64)}`;
        published.add(digest);
        return digest;
      }),
    };
  });
  afterEach(() => rmSync(context, { recursive: true, force: true }));

  const deps = (): ResolveDeps => ({
    accountId: ACCOUNT,
    contextDir: context,
    registry,
    records,
    latestRolloutFailed: async (name) => {
      expect(name).toBe(REPOSITORY);
      if (rolloutState === 'unreadable') throw new Error('Container rollout API HTTP 503');
      return rolloutState === 'failed';
    },
    readFile: (path) => readFileSync(path, 'utf8'),
    now: () => 0,
    fingerprint: async (dockerfile) => {
      const analysis = analyzeDockerfile(dockerfile);
      if (!analysis.ok) throw new Error(analysis.reason);
      return fingerprintInputs({
        contextDir: context,
        inputs: analysis.inputs,
        io: network,
        uv: 'uv',
      });
    },
  });

  it('builds on the first deploy and reuses the image on the next deploy with unchanged inputs', async () => {
    const first = await resolveContainerImage(target, deps());
    expect(first).toMatchObject({
      outcome: 'built',
      reference: `${REGISTRY_REPOSITORY}@${DIGEST}`,
    });
    expect(registry.buildAndPush).toHaveBeenCalledWith(
      target,
      REGISTRY_REPOSITORY,
      `inputs-${first.key}`,
      false
    );

    const second = await resolveContainerImage(target, deps());
    expect(second).toMatchObject({
      outcome: 'reused',
      key: first.key,
      reference: `${REGISTRY_REPOSITORY}@${DIGEST}`,
    });
    expect(registry.buildAndPush).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['failed', /no rollout is known to have delivered the image/],
    ['unreadable', /rollout state unreadable/],
  ] as const)(
    'builds a fresh digest instead of reusing when the latest rollout is %s',
    async (state, reason) => {
      const first = await resolveContainerImage(target, deps());
      rolloutState = state;
      const next = await resolveContainerImage(target, deps());
      // Same inputs, so the same key, but a new digest: Wrangler sees a changed
      // image and starts a new rollout for the gate to wait on.
      expect(next).toMatchObject({ outcome: 'built', key: first.key });
      expect(next.reason).toMatch(reason);
      expect(next.reference).toBe(`${REGISTRY_REPOSITORY}@${NEW_DIGEST}`);
      expect(registry.buildAndPush.mock.lastCall?.[3]).toBe(true);
      // The new digest replaces the recorded one, so the next deploy does not go back.
      rolloutState = 'completed';
      expect(await resolveContainerImage(target, deps())).toMatchObject({
        outcome: 'reused',
        reference: `${REGISTRY_REPOSITORY}@${NEW_DIGEST}`,
      });
    }
  );

  it('builds an image the registry holds but no deploy recorded', async () => {
    await resolveContainerImage(target, deps());
    records.digests.clear();
    expect(await resolveContainerImage(target, deps())).toMatchObject({
      outcome: 'built',
      cause: 'inputs-changed',
    });
    expect(registry.appendFiles).not.toHaveBeenCalled();
  });

  it('builds when a recorded image is gone from the registry', async () => {
    await resolveContainerImage(target, deps());
    published.delete(DIGEST);
    expect((await resolveContainerImage(target, deps())).outcome).toBe('built');
    expect(registry.appendFiles).not.toHaveBeenCalled();
  });

  it('builds when the records cannot be read, and deploys an image it could not record', async () => {
    await resolveContainerImage(target, deps());
    records.read.mockRejectedValueOnce(new Error('Build cache read failed (HTTP 500)'));
    records.write.mockRejectedValue(new Error('Build cache write failed (HTTP 500)'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await resolveContainerImage(target, deps())).toMatchObject({
      outcome: 'built',
      cause: 'records-unreadable',
      reference: `${REGISTRY_REPOSITORY}@${NEW_DIGEST}`,
    });
    expect(errors).toHaveBeenCalledTimes(2);
    errors.mockRestore();
  });

  describe('when only compiled binaries changed', () => {
    const agent = 'container-artifacts/vm-agent-linux-amd64';
    const version = 'container-artifacts/vm-agent-version.json';
    const release = (bytes: string) => {
      writeFileSync(join(context, agent), bytes);
      writeFileSync(join(context, version), `{"sha256":"${bytes}"}`);
    };

    it('puts them on the last full build, never on an earlier append, then reuses the result', async () => {
      const first = await resolveContainerImage(target, deps());
      for (const [index, bytes] of ['v2', 'v3'].entries()) {
        release(bytes);
        const next = await resolveContainerImage(target, deps());
        const digest = `sha256:${String(index + 1).repeat(64)}`;
        expect(next).toMatchObject({
          outcome: 'appended',
          reference: `${REGISTRY_REPOSITORY}@${digest}`,
        });
        expect(next.key).not.toBe(first.key);
        expect(registry.appendFiles).toHaveBeenLastCalledWith(
          REGISTRY_REPOSITORY,
          DIGEST,
          `inputs-${next.key}`,
          COMPILED_FILES[target.dockerfile]
        );
        expect(await resolveContainerImage(target, deps())).toMatchObject({
          outcome: 'reused',
          reference: `${REGISTRY_REPOSITORY}@${digest}`,
        });
      }
      expect(registry.buildAndPush).toHaveBeenCalledTimes(1);
    });

    it.each([
      [
        'a Debian security update',
        () => {
          upstream.aptIndex['bookworm-security'] = 'f'.repeat(64);
        },
      ],
      [
        'a transitive npm release',
        () => {
          upstream.npm.zod = '4.7.0';
        },
      ],
      [
        'another copied file',
        () =>
          writeFileSync(
            join(context, 'container-entrypoints/vm-agent-bootstrap.sh'),
            '#!/bin/sh\n'
          ),
      ],
      [
        'the Dockerfile',
        () => {
          const path = join(context, target.dockerfile);
          writeFileSync(path, `${readFileSync(path, 'utf8')}\nLABEL changed=yes\n`);
        },
      ],
    ])('builds in full when %s changed as well', async (_name, change) => {
      await resolveContainerImage(target, deps());
      release('v2');
      change();
      expect((await resolveContainerImage(target, deps())).outcome).toBe('built');
      expect(registry.appendFiles).not.toHaveBeenCalled();
      expect(registry.buildAndPush).toHaveBeenCalledTimes(2);
    });

    it.each(['failed', 'unreadable'] as const)(
      'builds in full when the latest rollout is %s',
      async (state) => {
        await resolveContainerImage(target, deps());
        release('v2');
        rolloutState = state;
        expect((await resolveContainerImage(target, deps())).outcome).toBe('built');
        expect(registry.appendFiles).not.toHaveBeenCalled();
      }
    );

    it('builds in full and says why when the append fails', async () => {
      await resolveContainerImage(target, deps());
      release('v2');
      registry.appendFiles.mockRejectedValueOnce(new Error('spawn crane ENOENT'));
      const next = await resolveContainerImage(target, deps());
      expect(next).toMatchObject({
        outcome: 'built',
        cause: 'append-failed',
        reference: `${REGISTRY_REPOSITORY}@${NEW_DIGEST}`,
      });
      expect(next.reason).toMatch(/append failed \(spawn crane ENOENT\)/);
    });
  });

  it('never reuses when a resolved npm tree runs an unreviewed install script', async () => {
    await resolveContainerImage(target, deps());
    upstream.installScriptPackage = 'sneaky-postinstall';
    const decision = await resolveContainerImage(target, deps());
    expect(decision.outcome).toBe('rebuild-by-wrangler');
    expect(decision.reason).toMatch(/sneaky-postinstall has an unreviewed install script/);
  });

  it('accepts a reviewed install script (control)', async () => {
    upstream.installScriptPackage = 'node-pty';
    expect((await resolveContainerImage(target, deps())).outcome).toBe('built');
  });

  it('resolves each global npm package in its own tree', async () => {
    await resolveContainerImage(target, deps());
    expect(network.npmCalls).toHaveLength(6);
    expect(new Set(network.npmCalls.map((call) => call.split(' in ')[1])).size).toBe(6);
  });

  it.each([
    [
      'a Debian security update',
      (_c: string, u: Upstream) => (u.aptIndex['bookworm-security'] = 'f'.repeat(64)),
    ],
    ['a new gh release', (_c: string, u: Upstream) => (u.aptIndex.stable = '9'.repeat(64))],
    ['a transitive npm release', (_c: string, u: Upstream) => (u.npm.zod = '4.7.0')],
    [
      'a transitive PyPI release',
      (_c: string, u: Upstream) => (u.pypi = 'mistral-vibe==2.25.8\nrich==13.1.0\n'),
    ],
    [
      'a changed fetched URL',
      (_c: string, u: Upstream) => (u.urls['https://astral.sh/uv/0.13.8/install.sh'] = 'changed'),
    ],
  ])('rebuilds and pushes a new digest after %s', async (_name, change) => {
    const first = await resolveContainerImage(target, deps());
    change(context, upstream);
    const next = await resolveContainerImage(target, deps());
    expect(next.outcome).toBe('built');
    expect(next.key).not.toBe(first.key);
    expect(next.reference).toBe(`${REGISTRY_REPOSITORY}@${NEW_DIGEST}`);
    expect(registry.buildAndPush).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['an apt index cannot be read', 'fetch'],
    ['npm resolution fails', 'npm'],
    ['uv is missing', 'uv'],
  ])('never reuses when %s; Wrangler rebuilds instead', async (_name, failing) => {
    await resolveContainerImage(target, deps()); // an image exists for the current inputs
    upstream.failing.add(failing);
    const decision = await resolveContainerImage(target, deps());
    expect(decision).toMatchObject({ outcome: 'rebuild-by-wrangler', reference: null, key: null });
    expect(decision.reason).toMatch(/^fingerprint failed/);
    expect(registry.has).not.toHaveBeenCalled();
  });

  it('never reuses when a copied input is missing', async () => {
    await resolveContainerImage(target, deps());
    rmSync(join(context, 'container-artifacts/vm-agent-version.json'));
    const decision = await resolveContainerImage(target, deps());
    expect(decision.outcome).toBe('rebuild-by-wrangler');
    expect(decision.reason).toMatch(/fingerprint failed/);
  });

  it('never reuses when an executed build script changed since review', async () => {
    await resolveContainerImage(target, deps());
    writeFileSync(
      join(context, 'container-artifacts/install-opencode.sh'),
      'curl https://example.com/latest | sh\n'
    );
    const decision = await resolveContainerImage(target, deps());
    expect(decision.outcome).toBe('rebuild-by-wrangler');
    expect(decision.reason).toMatch(/reviewed content/);
  });

  it('never reuses an image whose Dockerfile gained an unrecognised installer', async () => {
    const path = join(context, target.dockerfile);
    writeFileSync(path, `${readFileSync(path, 'utf8')}\nRUN pip install requests\n`);
    const decision = await resolveContainerImage(target, deps());
    expect(decision).toMatchObject({ outcome: 'rebuild-by-wrangler', key: null });
    expect(decision.reason).toMatch(/pip is not fingerprinted/);
    expect(registry.has).not.toHaveBeenCalled();
  });

  it('rebuilds through Wrangler when the registry lookup is in doubt', async () => {
    await resolveContainerImage(target, deps());
    registry.has.mockRejectedValueOnce(new Error('docker manifest inspect exited 1: unauthorized'));
    const decision = await resolveContainerImage(target, deps());
    expect(decision.outcome).toBe('rebuild-by-wrangler');
    expect(decision.reason).toMatch(/registry lookup failed/);
    expect(registry.buildAndPush).toHaveBeenCalledTimes(1);
  });

  it('records nothing for a malformed pushed digest and leaves the image to Wrangler', async () => {
    registry.buildAndPush.mockResolvedValueOnce('sha256:not-a-digest');
    expect((await resolveContainerImage(target, deps())).outcome).toBe('rebuild-by-wrangler');
    expect(records.write).not.toHaveBeenCalled();
  });

  it('rebuilds through Wrangler when the push fails, but fails the deploy when the build fails', async () => {
    registry.buildAndPush.mockRejectedValueOnce(new Error('docker push exited 1'));
    const pushFailed = await resolveContainerImage(target, deps());
    expect(pushFailed).toMatchObject({ outcome: 'rebuild-by-wrangler', reference: null });
    expect(pushFailed.reason).toMatch(/push failed/);

    registry.buildAndPush.mockRejectedValueOnce(new ImageBuildError('docker build exited 1'));
    await expect(resolveContainerImage(target, deps())).rejects.toThrow(ImageBuildError);
  });
});

describe('resolveContainerImage for the sandbox image', () => {
  it('builds once, then reuses, and rebuilds after an Ubuntu security update', async () => {
    const context = mkdtempSync(join(tmpdir(), 'sam-sandbox-context-'));
    try {
      cpSync(join(root, 'apps/api/Dockerfile.sandbox'), join(context, 'Dockerfile.sandbox'));
      mkdirSync(join(context, 'scripts'));
      for (const name of [
        'codex-device-auth.mjs',
        'claude-setup-protocol.mjs',
        'claude-setup-token.mjs',
      ])
        cpSync(join(root, 'apps/api/scripts', name), join(context, 'scripts', name));
      const upstream: Upstream = { aptIndex: {}, urls: {}, npm: {}, pypi: '', failing: new Set() };
      const network = fakeNetwork(upstream);
      const records = fakeRecords();
      let pushes = 0;
      const registry: RegistryIo = {
        has: async () => true,
        appendFiles: () => Promise.reject(new Error('the sandbox image has no compiled files')),
        buildAndPush: async () => (pushes++ ? NEW_DIGEST : DIGEST),
      };
      const sandbox: ContainerTarget = {
        className: 'SandboxDO',
        dockerfile: 'Dockerfile.sandbox',
        repository: 'sam-api-staging-sandboxdo-staging',
      };
      const deps: ResolveDeps = {
        accountId: ACCOUNT,
        contextDir: context,
        registry,
        records,
        latestRolloutFailed: async () => false,
        readFile: (path) => readFileSync(path, 'utf8'),
        now: () => 0,
        fingerprint: async (dockerfile) => {
          const analysis = analyzeDockerfile(dockerfile);
          if (!analysis.ok) throw new Error(analysis.reason);
          return fingerprintInputs({
            contextDir: context,
            inputs: analysis.inputs,
            io: network,
            uv: 'uv',
          });
        },
      };
      expect((await resolveContainerImage(sandbox, deps)).outcome).toBe('built');
      // It has no compiled files, so there is no append base to record.
      expect(records.write).toHaveBeenCalledTimes(1);
      expect((await resolveContainerImage(sandbox, deps)).outcome).toBe('reused');
      expect(network.npmCalls).toHaveLength(4); // two packages, two runs, one tree each
      upstream.aptIndex['jammy-security'] = '7'.repeat(64);
      const next = await resolveContainerImage(sandbox, deps);
      expect(next).toMatchObject({
        outcome: 'built',
        reference: `registry.cloudflare.com/${ACCOUNT}/sam-api-staging-sandboxdo-staging@${NEW_DIGEST}`,
      });
    } finally {
      rmSync(context, { recursive: true, force: true });
    }
  });
});

describe('COMPILED_FILES', () => {
  // An append skips every build step after the COPY. That is only the same image when those
  // steps do not read the compiled file, so each one is listed here in full.
  const HARMLESS_LATER_STEPS: Record<string, string[]> = {
    'Dockerfile.vm-agent-container': [
      'RUN chmod +x /usr/local/bin/vm-agent-bootstrap /usr/local/bin/vm-agent && mkdir -p /workspaces /var/lib/vm-agent/agents/bin /var/lib/vm-agent/agents/npm /var/lib/vm-agent/agents/uv-tools /var/lib/vm-agent/agents/uv-python && touch /usr/local/bin/git-credential-sam && chown -R node:node /workspaces /var/lib/vm-agent /usr/local/bin/git-credential-sam',
    ],
    'Dockerfile.compose-builder': [
      'RUN chmod 0755 /usr/local/bin/sam-builder /usr/local/bin/compose-builder',
    ],
  };
  const instructions = (dockerfile: string) =>
    readFileSync(join(root, 'apps/api', dockerfile), 'utf8')
      .split('\n')
      .filter((line) => !line.startsWith('#'))
      .join('\n')
      .replace(/\\\n\s*/g, '')
      .split('\n')
      .map((line) => line.trim().replace(/\s+/g, ' '))
      .filter(Boolean);

  it('names every binary the agent build puts into an image, with the mode it runs with', () => {
    // An append skips the Dockerfile's chmod, so a wrong mode here is a container that cannot start.
    const modes: Record<string, number> = {
      '/usr/local/bin/vm-agent': 0o755,
      '/etc/sam/vm-agent-version.json': 0o644,
      '/usr/local/bin/sam-builder': 0o755,
    };
    const compiled = ['Dockerfile.sandbox', ...Object.keys(COMPILED_FILES)].flatMap((dockerfile) =>
      instructions(dockerfile).flatMap((line) => {
        const copy =
          /^COPY (?:--chmod=\d+ )?(container-artifacts\/(?:vm-agent|sam-builder)-\S+) (\S+)$/;
        const match = copy.exec(line);
        return match ? [[dockerfile, match[1], match[2], modes[match[2]]]] : [];
      })
    );
    expect(compiled).toEqual(
      Object.entries(COMPILED_FILES).flatMap(([dockerfile, files]) =>
        files.map((file) => [dockerfile, file.source, file.destination, file.mode])
      )
    );
  });

  it.each(Object.keys(COMPILED_FILES))('are only given a mode after their COPY in %s', (name) => {
    const lines = instructions(name);
    const first = lines.findIndex((line) =>
      COMPILED_FILES[name].some((file) => line.includes(file.source))
    );
    expect(first).toBeGreaterThan(-1);
    const later = lines.slice(first);
    expect(later.filter((line) => /^(?:RUN|ADD|ONBUILD|VOLUME)\b/.test(line))).toEqual(
      HARMLESS_LATER_STEPS[name]
    );
    expect(later.some((line) => line.startsWith('FROM'))).toBe(false);
  });
});

describe('applyImageOverrides', () => {
  const generated = [
    '[[containers]]',
    'class_name = "SandboxDO"',
    'image = "./Dockerfile.sandbox"',
    '',
    '[[env.staging.containers]]',
    'class_name = "SandboxDO"',
    'image = "./Dockerfile.sandbox"',
    'max_instances = 6',
    '',
    '[[env.staging.containers]]',
    'class_name = "VmAgentContainer"',
    'image = "./Dockerfile.vm-agent-container"',
    'max_instances = 3',
    '',
  ].join('\n');
  const reference = `${REGISTRY_REPOSITORY}@${DIGEST}`;

  it('points only the overridden generated container at the registry image', () => {
    const toml = applyImageOverrides(generated, 'staging', { VmAgentContainer: reference });
    expect(toml).toContain(`image = "${reference}"`);
    expect(toml).toContain('image = "./Dockerfile.sandbox"');
    expect(toml.match(/Dockerfile\.sandbox/g)).toHaveLength(2); // top level and env untouched
    expect(toml).toContain('max_instances = 3');
  });

  it('leaves the file untouched with no overrides', () => {
    expect(applyImageOverrides(generated, 'staging', {})).toBe(generated);
  });

  it('fails when the env section or class is missing, or the reference is not digest-pinned', () => {
    expect(() =>
      applyImageOverrides(generated, 'production', { VmAgentContainer: reference })
    ).toThrow(/No generated containers/);
    expect(() => applyImageOverrides(generated, 'staging', { Other: reference })).toThrow(
      /No generated container Other/
    );
    expect(() =>
      applyImageOverrides(generated, 'staging', {
        VmAgentContainer: `${REGISTRY_REPOSITORY}:latest`,
      })
    ).toThrow(/digest-pinned/);
  });
});

describe('latestRolloutFailedIn', () => {
  it('reads the highest-target rollout only', () => {
    expect(
      latestRolloutFailedIn(
        [
          { status: 'failed', target_version: 3 },
          { status: 'completed', target_version: 4, targetImage: 'image@now' },
        ],
        'image@now'
      )
    ).toBe(false);
    for (const status of ['failed', 'cancelled', 'canceled'])
      expect(
        latestRolloutFailedIn([
          { status: 'completed', target_version: 3 },
          { status, target_version: 4 },
        ])
      ).toBe(true);
    expect(latestRolloutFailedIn([{ status: 'progressing', target_version: 4 }])).toBe(false);
  });

  it('sees an application whose image no rollout delivered', () => {
    const rollout = (status: string) => [{ status, target_version: 4, targetImage: 'image@old' }];
    expect(latestRolloutFailedIn(rollout('completed'), 'image@new')).toBe(true);
    expect(latestRolloutFailedIn(rollout('completed'), 'image@old')).toBe(false);
    // While a rollout runs, the application still names the previous image.
    expect(latestRolloutFailedIn(rollout('progressing'), 'image@before')).toBe(false);
  });

  it('trusts no history that cannot show the image was delivered', () => {
    const completed = { status: 'completed', target_version: 4 };
    expect(latestRolloutFailedIn([], 'image@now')).toBe(true);
    expect(latestRolloutFailedIn([completed], 'image@now')).toBe(true);
    expect(latestRolloutFailedIn([{ ...completed, targetImage: 'image@now' }])).toBe(true);
    expect(latestRolloutFailedIn([completed])).toBe(true);
  });
});

describe('summaryMarkdown', () => {
  it('lists the outcome, reason and short key per class', () => {
    const summary = summaryMarkdown([
      {
        className: 'SandboxDO',
        key: 'k'.repeat(64),
        outcome: 'reused',
        cause: 'inputs-unchanged',
        reason: 'inputs unchanged',
        reference: `${REGISTRY_REPOSITORY}@${DIGEST}`,
        seconds: 3,
      },
      {
        className: 'VmAgentContainer',
        key: null,
        outcome: 'rebuild-by-wrangler',
        cause: 'fingerprint-failed',
        reason: 'fingerprint failed: a|b',
        reference: null,
        seconds: 1,
      },
    ]);
    expect(summary).toContain(
      '| SandboxDO | reused | inputs unchanged | kkkkkkkkkkkkkkkk | sha256:dddddddddddd | 3s |'
    );
    expect(summary).toContain(
      '| VmAgentContainer | rebuild-by-wrangler | fingerprint failed: a b | - | - | 1s |'
    );
  });
});
