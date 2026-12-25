import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
