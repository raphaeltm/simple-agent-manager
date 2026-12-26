import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// @ts-expect-error Shared JavaScript cache helpers have no declaration file.
import * as buildCache from './installer-build-cache.mjs';
import { processRunner } from './installer-engine-contract.js';
import {
  FakeAccount,
  type JobResult,
  REGISTRY_PASSWORD,
  repositoryOf,
  SECRETS,
} from './installer-engine-image-fixture.js';

// The staged Codex archive is a stand-in, so its (separately tested) pin check cannot pass.
vi.mock('./installer-engine-runtime.js', async (original) => ({
  ...(await original<typeof import('./installer-engine-runtime.js')>()),
  verifyPublisherRuntime: () => undefined,
}));

const ALL = ['SandboxDO', 'VmAgentContainer', 'ComposeBuilderContainer'];
const counts = ({ builds, pushes, rollouts }: JobResult) => ({ builds, pushes, rollouts });
const tail = (job: JobResult) =>
  job.events.find((event) => event.phase === 'container-images')?.tail ?? [];

describe('container image reuse through the installer engine', () => {
  let account: FakeAccount;
  /** Deploys that must succeed. */
  const deploy = async (job?: Parameters<FakeAccount['deploy']>[0]) => {
    const result = await account.deploy(job);
    expect(result.error).toBeUndefined();
    expect(result.checkpoint?.status).toBe('completed');
    return result;
  };
  beforeEach(() => {
    account = new FakeAccount();
  });
  afterEach(() => {
    for (const path of account.directories) rmSync(path, { recursive: true, force: true });
  });

  it('builds, pushes and rolls out nothing when no image input changed', async () => {
    const first = await deploy();
    expect(counts(first)).toEqual({ builds: 3, pushes: 3, rollouts: 0 });
    const second = await deploy();
    expect(counts(second)).toEqual({ builds: 0, pushes: 0, rollouts: 0 });
    // Not merely absent work: the second job deployed the first job's three digests.
    expect(Object.keys(second.images).sort()).toEqual([...ALL].sort());
    expect(second.images).toEqual(first.images);
    for (const className of ALL)
      expect(second.images[className]).toBe(
        `${repositoryOf(className)}@${second.deployed[className]}`
      );
    expect(tail(second)).toEqual(ALL.map((name) => `${name}: reused (inputs unchanged)`));
  });

  it('builds only the image whose copied file changed', async () => {
    const first = await deploy();
    const second = await deploy({ sandboxScript: 'console.log("edited");' });
    expect(counts(second)).toEqual({ builds: 1, pushes: 1, rollouts: 1 });
    expect(second.images.SandboxDO).not.toBe(first.images.SandboxDO);
    expect(second.images.VmAgentContainer).toBe(first.images.VmAgentContainer);
    expect(second.images.ComposeBuilderContainer).toBe(first.images.ComposeBuilderContainer);
  });

  it('builds the two images that hold the VM agent when its source changed, then reuses them', async () => {
    const first = await deploy();
    const second = await deploy({ vmAgent: 'v2' });
    expect(counts(second)).toEqual({ builds: 2, pushes: 2, rollouts: 2 });
    expect(second.images.SandboxDO).toBe(first.images.SandboxDO);
    // This job restores the agent from the build cache instead of compiling it. Its key must not
    // depend on which of the two happened (file modes).
    const third = await deploy({ vmAgent: 'v2' });
    expect(third.commands.some(({ line }) => line.startsWith('make -C packages/vm-agent'))).toBe(
      false
    );
    expect(counts(third)).toEqual({ builds: 0, pushes: 0, rollouts: 0 });
    // Back to the first source, as when another branch deploys to a shared installation.
    const fourth = await deploy();
    expect(counts(fourth)).toEqual({ builds: 0, pushes: 0, rollouts: 2 });
    expect(fourth.images).toEqual(first.images);
  });

  it('builds again after an upstream package release (the key is not loosened)', async () => {
    await deploy();
    account.aptIndex = 'f'.repeat(64);
    // The compose builder installs nothing from the network.
    expect(counts(await deploy())).toEqual({ builds: 2, pushes: 2, rollouts: 2 });
    expect(counts(await deploy())).toEqual({ builds: 0, pushes: 0, rollouts: 0 });
  });

  describe('when only outside packages changed', () => {
    const HOUR = 60 * 60 * 1000;
    const START = Date.parse('2026-12-26T08:00:00Z');
    const NONE = { builds: 0, pushes: 0, rollouts: 0 };
    /** The compose builder installs nothing from the network, so it always matches strictly. */
    const TWO = { builds: 2, pushes: 2, rollouts: 2 };
    const staging = { config: { stagingMode: true } } as Parameters<FakeAccount['deploy']>[0];
    let releases = 0;
    const outsideRelease = () => {
      account.aptIndex = createHash('sha256').update(`${++releases}`).digest('hex');
    };
    /** A deploy `hours` after the first one, with outside packages that moved just before it. */
    const deployAfter = async (
      hours: number,
      job: Parameters<FakeAccount['deploy']>[0] = staging
    ) => {
      vi.setSystemTime(START + hours * HOUR);
      outsideRelease();
      return deploy(job);
    };
    /** Stored receipts that carry a build time: storage key of the manifest, and its content. */
    const buildReceipts = () =>
      [...account.objects]
        .filter(([key]) => key.startsWith('outputs/'))
        .map(([key, value]) => {
          const manifest = JSON.parse(value.toString());
          const content = account.objects.get(`objects/${manifest.files[0].sha256}`)?.toString();
          return { key, manifest, content: content ?? '' };
        })
        .filter(({ content }) => content.includes('builtAt'));
    /** Replace a receipt's content, authenticated with this installation's own key. */
    const rewrite = async (change: (build: Record<string, unknown>) => unknown) => {
      const root = mkdtempSync(join(tmpdir(), 'installer-receipt-'));
      account.directories.push(root);
      const store = {
        put: async (key: string, file: string) => void account.objects.set(key, readFileSync(file)),
      };
      const receipts = buildReceipts();
      expect(receipts).toHaveLength(3);
      for (const { manifest, content } of receipts) {
        const path = manifest.files[0].path as string;
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), JSON.stringify(change(JSON.parse(content))));
        const authKey = buildCache.cacheAuthKey(SECRETS.PULUMI_CONFIG_PASSPHRASE);
        await buildCache.save(store, authKey, manifest.key, root, [path], root);
      }
    };

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'], now: START });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('reuses a 23-hour-old image in staging mode, and says so', async () => {
      const first = await deploy(staging);
      expect(counts(first)).toEqual({ builds: 3, pushes: 3, rollouts: 0 });
      const second = await deployAfter(23);
      expect(counts(second)).toEqual(NONE);
      expect(second.images).toEqual(first.images);
      const reason = 'staging mode: only outside packages changed, image built 23 h 0 min ago';
      expect(tail(second)).toEqual([
        `SandboxDO: reused (${reason})`,
        `VmAgentContainer: reused (${reason})`,
        'ComposeBuilderContainer: reused (inputs unchanged)',
      ]);
    });

    it('builds the same image outside staging mode', async () => {
      // Built and recorded in staging mode, so only the mode of the second deploy differs.
      await deploy(staging);
      expect(counts(await deployAfter(1, {}))).toEqual(TWO);
      expect(buildReceipts()).toHaveLength(3);
    });

    it('builds once when the receipts predate build times', async () => {
      await deploy(staging);
      for (const { key } of buildReceipts()) account.objects.delete(key);
      expect(counts(await deployAfter(1))).toEqual(TWO);
      expect(counts(await deployAfter(2))).toEqual(NONE);
    });

    it('never goes back to an older image after a strict build', async () => {
      const first = await deploy(staging);
      const strict = await deployAfter(1, {});
      expect(counts(strict)).toEqual(TWO);
      const back = await deployAfter(2);
      expect(counts(back)).toEqual(NONE);
      expect(back.images).toEqual(strict.images);
      expect(back.images.SandboxDO).not.toBe(first.images.SandboxDO);
      expect(tail(back)[0]).toContain('image built 1 h 0 min ago');
    });

    it('never goes back to an image whose rollout failed before a strict build', async () => {
      await deploy();
      const edited = { sandboxScript: 'console.log("edited");' };
      const failed = await account.deploy({ ...staging, ...edited, rollout: 'failed' });
      expect(failed.error).toBeDefined();
      const strict = await deployAfter(1, edited);
      const back = await deployAfter(2, { ...staging, ...edited });
      expect(back.images.SandboxDO).toBe(strict.images.SandboxDO);
      expect(back.images.SandboxDO).not.toBe(failed.images.SandboxDO);
    });

    it.each([
      ['its push failed', { fails: (line: string) => line.startsWith('docker push') }],
      ['the registry was unreadable', { down: true }],
    ])('never goes back to an older image after Wrangler built one because %s', async (_, how) => {
      const first = await deploy(staging);
      account.registryDown = 'down' in how;
      // The failed push needs a build, so that deploy is a strict one.
      const wrangler = await deployAfter(1, 'fails' in how ? how : staging);
      account.registryDown = false;
      expect(wrangler.deployed.SandboxDO).toBe('wrangler');
      const next = await deployAfter(2);
      expect(tail(next)[0]).toBe('SandboxDO: built (no image for these inputs)');
      expect(tail(next)[1]).toBe('VmAgentContainer: built (no image for these inputs)');
      expect(next.images.SandboxDO).not.toBe(first.images.SandboxDO);
    });

    it('returns to the strict rule on the next deploy after staging mode is turned off', async () => {
      const first = await deploy(staging);
      expect(counts(await deployAfter(1))).toEqual(NONE);
      const strict = await deploy();
      expect(counts(strict)).toEqual(TWO);
      expect(strict.images.SandboxDO).not.toBe(first.images.SandboxDO);
    });

    it('builds again at 24 hours, however often the image was reused before', async () => {
      const first = await deploy(staging);
      for (const hours of [6, 12, 18, 23.99])
        expect(counts(await deployAfter(hours))).toEqual(NONE);
      const rebuilt = await deployAfter(24);
      expect(counts(rebuilt)).toEqual(TWO);
      expect(rebuilt.images.SandboxDO).not.toBe(first.images.SandboxDO);
      // The new image has its own 24 hours.
      expect(counts(await deployAfter(47))).toEqual(NONE);
      expect(counts(await deployAfter(48))).toEqual(TWO);
    });

    it('counts the age from the start of the build', async () => {
      // The first image takes an hour to build; the 24 hours began before that.
      const slow = (moment: string) => {
        if (moment.startsWith('docker build') && moment.includes('sandboxdo'))
          vi.setSystemTime(START + HOUR);
        return false;
      };
      await deploy({ ...staging, lost: slow });
      const second = await deployAfter(24);
      expect(tail(second)[0]).toBe('SandboxDO: built (no image for these inputs)');
      expect(tail(second)[1]).toContain('image built 23 h 0 min ago');
    });

    it('keeps the pushed image when its build record cannot be stored', async () => {
      let puts = Number.NaN;
      const failing = (moment: string) => {
        if (moment.startsWith('after docker push') && moment.includes('sandboxdo')) puts = 0;
        if (moment.startsWith('docker build')) puts = Number.NaN;
        // The first two writes after the push are the digest's receipt.
        if (moment.startsWith('cache put') && ++puts > 2) throw new Error('storage unavailable');
        return false;
      };
      const first = await deploy({ ...staging, lost: failing });
      expect(counts(first)).toEqual({ builds: 3, pushes: 3, rollouts: 0 });
      expect(first.deployed.SandboxDO).toMatch(/^sha256:/);
      expect(tail(first)[0]).toContain('build record not updated');
      const second = await deployAfter(1);
      expect(tail(second)[0]).toBe('SandboxDO: built (no image for these inputs)');
      expect(tail(second)[1]).toContain('VmAgentContainer: reused (staging mode');
    });

    it('takes the maximum age from its setting', async () => {
      const env = { CONTAINER_IMAGE_STAGING_MAX_AGE_MS: String(2 * HOUR) };
      await deploy({ ...staging, env });
      expect(counts(await deployAfter(1, { ...staging, env }))).toEqual(NONE);
      expect(counts(await deployAfter(2, { ...staging, env }))).toEqual(TWO);
    });

    it('refuses a maximum age above 24 hours, and leaves the builds to Wrangler', async () => {
      const env = { CONTAINER_IMAGE_STAGING_MAX_AGE_MS: String(25 * HOUR) };
      await deploy(staging);
      const second = await deployAfter(1, { ...staging, env });
      expect(new Set(Object.values(second.deployed))).toEqual(new Set(['wrangler']));
    });

    it('builds an image whose own file changed, and reuses the other', async () => {
      await deploy(staging);
      const second = await deployAfter(1, { ...staging, sandboxScript: 'console.log("edited");' });
      expect(counts(second)).toEqual({ builds: 1, pushes: 1, rollouts: 1 });
      expect(tail(second)[0]).toBe('SandboxDO: built (no image for these inputs)');
      expect(tail(second)[1]).toContain('VmAgentContainer: reused (staging mode');
    });

    it('builds the images that hold a changed VM agent', async () => {
      await deploy(staging);
      const second = await deployAfter(1, { ...staging, vmAgent: 'v2' });
      expect(counts(second)).toEqual(TWO);
      expect(tail(second)[0]).toContain('SandboxDO: reused (staging mode');
    });

    it('never deploys a digest someone else pushed over the recorded tag', async () => {
      await deploy(staging);
      const planted = `sha256:${'e'.repeat(64)}`;
      for (const tag of account.tags.keys()) account.tags.set(tag, planted);
      const second = await deployAfter(1);
      expect(counts(second)).toEqual({ builds: 3, pushes: 3, rollouts: 3 });
      expect(Object.values(second.deployed)).not.toContain(planted);
      expect(tail(second)[0]).toContain('is not the one this installation pushed');
    });

    it('builds when the image is gone from the registry', async () => {
      await deploy(staging);
      account.tags.clear();
      expect(counts(await deployAfter(1))).toEqual({ builds: 3, pushes: 3, rollouts: 3 });
    });

    it('builds when a build time was changed without this installation’s key', async () => {
      await deploy(staging);
      const sha = (value: string) => createHash('sha256').update(value).digest('hex');
      for (const { key, manifest, content } of buildReceipts()) {
        const forged = content.replace(String(START), String(START + 23 * HOUR));
        expect(forged).not.toBe(content);
        const files = [{ ...manifest.files[0], sha256: sha(forged) }];
        account.objects.set(`objects/${sha(forged)}`, Buffer.from(forged));
        account.objects.set(key, Buffer.from(JSON.stringify({ ...manifest, files })));
      }
      // Were the forged time believed, these images would be two hours old.
      expect(counts(await deployAfter(25))).toEqual(TWO);
    });

    it('builds when the receipt is gone or unreadable, and replaces it', async () => {
      await deploy(staging);
      for (const { key } of buildReceipts()) account.objects.delete(key);
      expect(counts(await deployAfter(1))).toEqual(TWO);
      for (const { key } of buildReceipts()) account.objects.set(key, Buffer.from('not JSON'));
      expect(counts(await deployAfter(2))).toEqual(TWO);
      expect(counts(await deployAfter(3))).toEqual(NONE);
    });

    it.each([
      ['no build time', ({ tag, digest }: Record<string, unknown>) => ({ tag, digest })],
      ['a build time of null', (build: object) => ({ ...build, builtAt: null })],
      ['a build time in words', (build: object) => ({ ...build, builtAt: 'today' })],
      ['a build time in the future', (build: object) => ({ ...build, builtAt: START + 2 * HOUR })],
      ['another digest', (build: object) => ({ ...build, digest: `sha256:${'e'.repeat(64)}` })],
      ['another tag', (build: object) => ({ ...build, tag: 'latest' })],
      ['no object', () => null],
    ])('builds when an authentic receipt has %s', async (_name, change) => {
      await deploy(staging);
      await rewrite(change);
      expect(counts(await deployAfter(1))).toEqual(TWO);
    });

    it('reuses after an authentic receipt is rewritten unchanged', async () => {
      // The control for the cases above: rewriting alone does not cause the builds.
      await deploy(staging);
      await rewrite((build) => build);
      expect(counts(await deployAfter(1))).toEqual(NONE);
    });

    it('builds a fresh digest after a failed rollout', async () => {
      await deploy(staging);
      const edited = { ...staging, sandboxScript: 'console.log("edited");' };
      const failed = await account.deploy({ ...edited, rollout: 'failed' });
      expect(failed.error?.message).toContain('publish-application failed');
      const retry = await deployAfter(1, edited);
      expect(counts(retry)).toEqual({ builds: 1, pushes: 1, rollouts: 1 });
      expect(retry.images.SandboxDO).not.toBe(failed.images.SandboxDO);
      expect(tail(retry)[0]).toContain('latest rollout failed');
    });
  });

  describe('trusts only a digest this installation pushed', () => {
    const tagOf = (className: string) =>
      [...account.tags.keys()].find((tag) =>
        tag.startsWith(`${repositoryOf(className)}:inputs-`)
      ) as string;

    it('builds and repairs the tag when the image is gone from the registry', async () => {
      await deploy();
      account.tags.delete(tagOf('SandboxDO'));
      const second = await deploy();
      expect(counts(second)).toEqual({ builds: 1, pushes: 1, rollouts: 1 });
      expect(tail(second)[0]).toContain('is gone from the registry');
      expect(counts(await deploy())).toEqual({ builds: 0, pushes: 0, rollouts: 0 });
    });

    it('never deploys an image someone else pushed over the tag', async () => {
      await deploy();
      const planted = `sha256:${'e'.repeat(64)}`;
      account.tags.set(tagOf('VmAgentContainer'), planted);
      const second = await deploy();
      expect(counts(second)).toEqual({ builds: 1, pushes: 1, rollouts: 1 });
      expect(Object.values(second.deployed)).not.toContain(planted);
      expect(second.images.VmAgentContainer).not.toContain(planted);
      expect(tail(second).join()).toContain('is not the one this installation pushed');
      expect(counts(await deploy())).toEqual({ builds: 0, pushes: 0, rollouts: 0 });
    });

    it('ignores receipts signed by another installation', async () => {
      await deploy();
      const other = await deploy({ passphrase: 'secret-state-installation-two' });
      expect(counts(other)).toEqual({ builds: 3, pushes: 3, rollouts: 3 });
    });

    it('ignores a receipt forged by someone who can write the storage bucket', async () => {
      const first = await deploy();
      const planted = `sha256:${'e'.repeat(64)}`;
      const sha = (value: string) => createHash('sha256').update(value).digest('hex');
      // Point the receipt at a planted digest, consistently. Only the MAC cannot be made.
      let forged = 0;
      for (const [key, value] of account.objects) {
        const text = value.toString();
        if (!key.startsWith('outputs/') || !text.includes(sha(first.deployed.SandboxDO))) continue;
        const manifest = text.replace(sha(first.deployed.SandboxDO), sha(planted));
        account.objects.set(key, Buffer.from(manifest));
        forged++;
      }
      expect(forged).toBe(1);
      account.objects.set(`objects/${sha(planted)}`, Buffer.from(planted));
      account.tags.set(tagOf('SandboxDO'), planted);
      const second = await deploy();
      expect(counts(second)).toEqual({ builds: 1, pushes: 1, rollouts: 1 });
      expect(Object.values(second.deployed)).not.toContain(planted);
    });

    it('leaves the build to Wrangler while the registry cannot be read', async () => {
      await deploy();
      account.registryDown = true;
      const second = await deploy();
      expect(counts(second)).toEqual({ builds: 3, pushes: 3, rollouts: 3 });
      expect(new Set(Object.values(second.deployed))).toEqual(new Set(['wrangler']));
    });
  });

  it('builds a fresh digest after a failed rollout, so the deploy rolls out again', async () => {
    const first = await deploy();
    const failed = await account.deploy({
      sandboxScript: 'console.log("edited");',
      rollout: 'failed',
    });
    expect(failed.error?.message).toContain('publish-application failed');
    expect(counts(failed)).toEqual({ builds: 1, pushes: 1, rollouts: 1 });
    // Same source again: the image exists and is receipted, but its rollout failed.
    const retry = await deploy({ sandboxScript: 'console.log("edited");' });
    expect(counts(retry)).toEqual({ builds: 1, pushes: 1, rollouts: 1 });
    expect(retry.images.SandboxDO).not.toBe(failed.images.SandboxDO);
    expect(retry.images.VmAgentContainer).toBe(first.images.VmAgentContainer);
    expect(tail(retry)[0]).toContain('latest rollout failed');
    expect(counts(await deploy({ sandboxScript: 'console.log("edited");' }))).toEqual({
      builds: 0,
      pushes: 0,
      rollouts: 0,
    });
  });

  describe('when the builder is lost and the job resumes in a new container', () => {
    const edited = { vmAgent: 'v2' };
    const afterLoss = async (lost: (moment: string) => boolean) => {
      await deploy();
      const interrupted = await account.deploy({ ...edited, lost });
      expect(interrupted.error).toBeDefined();
      const resumed = await deploy({ ...edited, checkpoint: interrupted.checkpoint });
      return { interrupted, resumed };
    };

    it('builds the image again when it was lost before its receipt was stored', async () => {
      const { interrupted, resumed } = await afterLoss((moment) =>
        moment.startsWith('after docker push')
      );
      expect(counts(interrupted)).toEqual({ builds: 1, pushes: 1, rollouts: 0 });
      expect(counts(resumed)).toEqual({ builds: 2, pushes: 2, rollouts: 2 });
    });

    it('reuses finished images when it was lost before the Worker deploy', async () => {
      const { interrupted, resumed } = await afterLoss((moment) =>
        moment.includes('wrangler pages deploy')
      );
      expect(counts(interrupted)).toEqual({ builds: 2, pushes: 2, rollouts: 0 });
      expect(counts(resumed)).toEqual({ builds: 0, pushes: 0, rollouts: 2 });
    });

    it('starts no second rollout when it was lost while the first was finishing', async () => {
      const { interrupted, resumed } = await afterLoss((moment) =>
        moment.startsWith('after pnpm --filter @simple-agent-manager/api exec wrangler deploy')
      );
      expect(counts(interrupted)).toEqual({ builds: 2, pushes: 2, rollouts: 2 });
      expect(counts(resumed)).toEqual({ builds: 0, pushes: 0, rollouts: 0 });
      expect(resumed.images).toEqual(interrupted.images);
    });

    it('waits for a rollout that is still running instead of starting another', async () => {
      await deploy();
      const interrupted = await account.deploy({
        ...edited,
        rollout: 'progressing',
        lost: (moment) =>
          moment.startsWith('after pnpm --filter @simple-agent-manager/api exec wrangler deploy'),
      });
      expect(interrupted.error).toBeDefined();
      const running = [...account.applications.values()].flatMap(({ rollouts }) =>
        rollouts.filter(({ status }) => status === 'progressing')
      );
      expect(running).toHaveLength(2);
      let polls = 0;
      const resumed = await deploy({
        ...edited,
        checkpoint: interrupted.checkpoint,
        lost: (moment) => {
          // The rollouts complete only after the gate has seen them unfinished twice.
          if (moment === 'sleep' && ++polls === 2)
            for (const rollout of running) rollout.status = 'completed';
          return false;
        },
      });
      expect(polls).toBeGreaterThanOrEqual(2);
      expect(counts(resumed)).toEqual({ builds: 0, pushes: 0, rollouts: 0 });
      expect(resumed.images).toEqual(interrupted.images);
    });
  });

  it('fails the deploy with Docker’s own output when an image cannot be built', async () => {
    const result = await account.deploy({ fails: (line) => line.startsWith('docker build') });
    expect(result.error?.message).toContain('bootstrap-api-tail failed');
    const failed = result.events.find((event) => event.status === 'failed');
    expect(failed).toMatchObject({ operation: 'container.images', exitCode: 1 });
    expect(failed?.tail?.join()).toContain('failed: docker build');
    expect(result.commands.some(({ line }) => line.includes('wrangler deploy'))).toBe(false);
  });

  it('leaves the VM-agent image to Wrangler when uv is missing, and reuses the others', async () => {
    const fails = (line: string) => line.startsWith('uv ');
    await deploy({ fails });
    const second = await deploy({ fails });
    expect(counts(second)).toEqual({ builds: 1, pushes: 1, rollouts: 1 });
    expect(second.deployed.VmAgentContainer).toBe('wrangler');
    expect(second.deployed.SandboxDO).toMatch(/^sha256:/);
  });

  it('leaves every image to Wrangler in legacy CI, which has no receipt store', async () => {
    const legacy = { config: { profile: 'legacy-ci', ownerEmail: undefined } } as Parameters<
      FakeAccount['deploy']
    >[0];
    await deploy(legacy);
    const second = await deploy(legacy);
    expect(counts(second)).toEqual({ builds: 3, pushes: 3, rollouts: 3 });
    expect(new Set(Object.values(second.deployed))).toEqual(new Set(['wrangler']));
    expect(account.objects.size).toBe(0);
  });

  it('gives a command its input, and judges one that ignores it by its exit code', async () => {
    const options = { cwd: '/', env: { PATH: process.env.PATH }, timeoutMs: 10_000 };
    const run = (executable: string, input?: string) =>
      processRunner.run({ executable, args: [] }, { ...options, input });
    expect(await run('cat', 'mistral-vibe==2.25.8\n')).toBe('mistral-vibe==2.25.8\n');
    expect(await run('cat')).toBe('');
    expect(await run('true', 'x'.repeat(1024 * 1024))).toBe('');
  });

  it('keeps secrets away from resolvers, arguments and events', async () => {
    const result = await deploy();
    const resolvers = result.commands.filter(({ line }) => /^(?:npm install|uv pip) /.test(line));
    expect(resolvers.length).toBeGreaterThan(5);
    for (const { env } of resolvers) expect(Object.keys(env).sort()).toEqual(['HOME', 'PATH']);
    const credentials = result.commands.filter(({ line }) =>
      line.includes('registries credentials')
    );
    expect(credentials.length).toBeGreaterThan(0);
    expect(credentials.every(({ privateOutput }) => privateOutput)).toBe(true);
    const visible = JSON.stringify([
      result.events,
      result.checkpoint,
      result.commands.map(({ line }) => line),
    ]);
    for (const secret of [...Object.values(SECRETS), REGISTRY_PASSWORD])
      expect(visible).not.toContain(secret);
    // dockerd runs without a NAT bridge in the builder.
    for (const { line } of result.commands.filter(({ line: l }) => l.startsWith('docker build')))
      expect(line).toContain('--network host');
  });
});
