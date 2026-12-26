import { readFileSync, rmSync, writeFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  type Deploy,
  FakeInstallation,
  type Result,
  SANDBOX_SCRIPT,
} from './installer-engine-staging-images-fixture';

const { bucket, state } = vi.hoisted(() => ({
  bucket: new Map<string, string>(),
  /** What the state bucket does besides storing: called for every record. */
  state: {
    read: (_body: string): void => undefined,
    write: (_body: string): void => undefined,
  },
}));
vi.mock('./installer-build-cache.mjs', async (original) => ({
  ...(await original<object>()),
  r2CacheStore: () => ({
    async get(key: string, file: string) {
      const value = bucket.get(key);
      if (value !== undefined) {
        state.read(value);
        writeFileSync(file, value);
      }
      return value !== undefined;
    },
    async put(key: string, file: string) {
      const body = readFileSync(file, 'utf8');
      state.write(body);
      bucket.set(key, body);
    },
  }),
}));
// The staged Codex archive is a stand-in, so it cannot match the pins of the real source.
vi.mock('./installer-engine-runtime.js', async (original) => ({
  ...(await original<object>()),
  verifyPublisherRuntime: () => undefined,
}));

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.parse('2026-12-26T00:00:00Z');
/** The rule `builder-validate.ts` holds stored labels to. */
const SERVICE_LABEL = /^[a-z0-9][a-z0-9 .-]{0,159}$/;
const LAUNCHER = 'apps/api/container-entrypoints/vm-agent-bootstrap.sh';

let sam: FakeInstallation;
let now: number;
beforeEach(() => {
  sam = new FakeInstallation();
  now = START;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  vi.stubEnv('PATH', sam.path);
  vi.stubGlobal('fetch', sam.fetch);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  bucket.clear();
  state.read = state.write = () => undefined;
  rmSync(sam.directory, { recursive: true, force: true });
});

/** A deploy that must succeed, by default in staging mode. */
async function deploy(job: Deploy = {}): Promise<Result> {
  const result = await sam.deploy({ stagingMode: true, ...job });
  if (result.error) throw result.error;
  return result;
}
const strict = { stagingMode: undefined };
const cost = ({ builds, appends, pushes, rollouts }: Result) => ({
  builds,
  appends,
  pushes,
  rollouts,
});
const NOTHING = { builds: 0, appends: 0, pushes: 0, rollouts: 0 };
/** What main does whenever an outside package moved: the compose builder installs none. */
const FULL = { builds: 2, appends: 0, pushes: 2, rollouts: 2 };
/** Records that carry a build time. */
const dated = () => [...bucket].filter(([, body]) => 'builtAt' in JSON.parse(body));

describe('an image whose outside packages moved, in an installation in staging mode', () => {
  it('is reused 23 hours after its full build, and says so with its age', async () => {
    const first = await deploy();
    expect(cost(first)).toEqual({ builds: 3, appends: 0, pushes: 3, rollouts: 3 });
    sam.outside = 'second';
    now += 23 * HOUR;
    const second = await deploy();
    expect(cost(second)).toEqual(NOTHING);
    expect(second.images).toEqual(first.images);
    expect(second.labels).toEqual([
      'sandboxdo reused staging-recent-image 1380-minutes-old',
      'vmagentcontainer reused staging-recent-image 1380-minutes-old',
      'composebuildercontainer reused inputs-unchanged',
    ]);
    for (const label of second.labels) expect(`container-image ${label}`).toMatch(SERVICE_LABEL);
  });

  it.each([
    ['one millisecond before 24 hours', 24 * HOUR - 1, NOTHING],
    ['at 24 hours', 24 * HOUR, FULL],
  ])('%s: %o', async (_when, age, expected) => {
    await deploy();
    sam.outside = 'second';
    now += age;
    expect(cost(await deploy())).toEqual(expected);
  });

  it('is built in full when it turns 24 hours old while its record is read', async () => {
    await deploy();
    sam.outside = 'second';
    now += 24 * HOUR - 1;
    state.read = (body) => {
      if ('builtAt' in JSON.parse(body)) now += 1;
    };
    expect((await deploy()).labels[0]).toBe('sandboxdo built inputs-changed');
  });

  it('is built in full 24 hours after its full build, however often it was reused', async () => {
    await deploy();
    for (const [index, hours] of [8, 8, 7].entries()) {
      sam.outside = `release-${index}`;
      now += hours * HOUR;
      expect(cost(await deploy())).toEqual(NOTHING);
    }
    sam.outside = 'last';
    now += HOUR;
    const last = await deploy();
    expect(cost(last)).toEqual(FULL);
    expect(last.labels[0]).toBe('sandboxdo built inputs-changed');
  });

  it('counts the age from the start of the build, not from its end', async () => {
    vi.mocked(Date.now).mockImplementation(() => now + sam.buildsStarted * HOUR);
    await deploy();
    expect(sam.buildsStarted).toBe(3);
    sam.outside = 'second';
    now += 21 * HOUR;
    // The first image: 24 hours after its build started, 23 after it ended.
    expect((await deploy()).labels[0]).toBe('sandboxdo built inputs-changed');
  });

  it('is built without the layer cache of Docker, so its packages are as new as its record', async () => {
    expect(await deploy()).toMatchObject({ builds: 3, uncached: 3 });
    sam.outside = 'second';
    expect(await deploy(strict)).toMatchObject({ builds: 2, uncached: 0 });
  });

  it('is built in full when one of its own files changed, alone', async () => {
    const first = await deploy();
    sam.outside = 'second';
    now += HOUR;
    const second = await deploy({ files: { [SANDBOX_SCRIPT]: 'changed' } });
    expect(cost(second)).toEqual({ builds: 1, appends: 0, pushes: 1, rollouts: 1 });
    expect(second.labels[0]).toBe('sandboxdo built inputs-changed');
    expect(second.images.VmAgentContainer).toBe(first.images.VmAgentContainer);
  });

  it('is built in full when its Dockerfile asks for something else', async () => {
    await deploy();
    now += HOUR;
    const path = 'apps/api/Dockerfile.sandbox';
    const files = { [path]: `${readFileSync(path, 'utf8')}\nENV CHANGED=1\n` };
    const second = await deploy({ files });
    expect(second.labels[0]).toBe('sandboxdo built inputs-changed');
  });

  it('is reused strictly, without an age, while nothing moved, even after a week', async () => {
    await deploy();
    now += 7 * 24 * HOUR;
    const second = await deploy();
    expect(cost(second)).toEqual(NOTHING);
    expect(second.labels[0]).toBe('sandboxdo reused inputs-unchanged');
  });
});

describe('new SAM binaries on an image whose outside packages moved, in staging mode', () => {
  it('are appended to a full build under 24 hours old, which never makes it younger', async () => {
    await deploy();
    // The compose builder installs nothing from outside, so its append is the strict one.
    const both = { builds: 0, appends: 2, pushes: 2, rollouts: 2 };
    for (const [index, hours] of [12, 11].entries()) {
      sam.outside = `release-${index}`;
      now += hours * HOUR;
      const next = await deploy({ binaries: `v${index + 2}` });
      expect(cost(next)).toEqual(both);
      expect(next.labels).toEqual([
        `sandboxdo reused staging-recent-image ${index ? 1380 : 720}-minutes-old`,
        `vmagentcontainer appended staging-recent-base ${index ? 1380 : 720}-minutes-old`,
        'composebuildercontainer appended binaries-changed',
      ]);
      for (const label of next.labels) expect(`container-image ${label}`).toMatch(SERVICE_LABEL);
    }
    sam.outside = 'last';
    now += HOUR;
    // Neither the appended image nor its base may be used now.
    for (const binaries of ['v3', 'v4']) {
      const label = (await deploy({ binaries })).labels[1];
      expect(label).toBe(
        binaries === 'v3'
          ? 'vmagentcontainer built inputs-changed'
          : 'vmagentcontainer appended binaries-changed'
      );
    }
  });

  it('leave an image that is reused with the age of its base', async () => {
    await deploy();
    sam.outside = 'second';
    now += 10 * HOUR;
    const appended = await deploy({ binaries: 'v2' });
    now += 13 * HOUR;
    const again = await deploy({ binaries: 'v2' });
    expect(again.images).toEqual(appended.images);
    expect(again.labels[1]).toBe('vmagentcontainer reused staging-recent-image 1380-minutes-old');
    now += HOUR;
    expect((await deploy({ binaries: 'v2' })).labels[1]).toBe(
      'vmagentcontainer built inputs-changed'
    );
  });

  it('keep the age of the base when nothing else had moved at the append', async () => {
    await deploy();
    now += 20 * HOUR;
    expect((await deploy({ binaries: 'v2' })).labels[1]).toBe(
      'vmagentcontainer appended binaries-changed'
    );
    sam.outside = 'second';
    now += 3 * HOUR;
    expect((await deploy({ binaries: 'v2' })).labels[1]).toBe(
      'vmagentcontainer reused staging-recent-image 1380-minutes-old'
    );
    now += HOUR;
    expect((await deploy({ binaries: 'v2' })).labels[1]).toBe(
      'vmagentcontainer built inputs-changed'
    );
  });

  it('do not give an old base the age of a newer build when upstream goes back to it', async () => {
    await deploy();
    sam.outside = 'second';
    now += 25 * HOUR;
    await deploy();
    sam.outside = 'first';
    const appended = await deploy({ binaries: 'v2' });
    expect(appended.labels[1]).toBe('vmagentcontainer appended binaries-changed');
    sam.outside = 'third';
    now += HOUR;
    const next = await deploy({ binaries: 'v2' });
    expect(next.labels[1]).toBe('vmagentcontainer appended staging-recent-base 60-minutes-old');
    expect(next.images.VmAgentContainer).not.toBe(appended.images.VmAgentContainer);
  });

  it('are still appended strictly when the time of the base cannot be read', async () => {
    await deploy();
    for (const [key] of dated()) bucket.set(key, 'not a record');
    expect((await deploy({ binaries: 'v2' })).labels[1]).toBe(
      'vmagentcontainer appended binaries-changed'
    );
  });

  it('never leave an image that a deploy outside staging mode would take for current', async () => {
    await deploy();
    sam.outside = 'second';
    const relaxed = await deploy({ binaries: 'v2' });
    expect(relaxed.labels[1]).toContain('appended staging-recent-base');
    const production = await deploy({ ...strict, binaries: 'v2' });
    expect(cost(production)).toEqual(FULL);
    expect(production.images.VmAgentContainer).not.toBe(relaxed.images.VmAgentContainer);
  });

  it('are not appended when another own file of the image changed', async () => {
    await deploy();
    sam.outside = 'second';
    const next = await deploy({ binaries: 'v2', files: { [LAUNCHER]: 'changed' } });
    expect(next.labels[1]).toBe('vmagentcontainer built inputs-changed');
  });
});

describe('without staging mode', () => {
  it('an image whose outside packages moved is built in full, a minute after its build', async () => {
    // The first deploy leaves everything the rule needs.
    await deploy();
    expect(dated()).not.toHaveLength(0);
    sam.outside = 'second';
    now += MINUTE;
    const next = await deploy(strict);
    expect(cost(next)).toEqual(FULL);
    expect(next.labels).toEqual([
      'sandboxdo built inputs-changed',
      'vmagentcontainer built inputs-changed',
      'composebuildercontainer reused inputs-unchanged',
    ]);
  });

  it('a setting in the environment of the deploy does not turn the rule on', async () => {
    await deploy();
    sam.outside = 'second';
    const env = { CONTAINER_IMAGE_STAGING_MODE: 'true' };
    expect(cost(await deploy({ ...strict, env }))).toEqual(FULL);
  });

  it('no build time is recorded', async () => {
    await deploy(strict);
    await deploy({ ...strict, binaries: 'v2' });
    expect(bucket.size).toBeGreaterThan(0);
    expect(dated()).toEqual([]);
  });
});

describe('a record staging mode cannot trust', () => {
  /** Changes every record that carries a build time. */
  const rewrite = (change: (body: string) => string | undefined) => {
    const records = dated();
    expect(records).not.toHaveLength(0);
    for (const [key, body] of records) {
      const changed = change(body);
      if (changed === undefined) bucket.delete(key);
      else bucket.set(key, changed);
    }
  };
  const edit = (fields: object) => (body: string) =>
    JSON.stringify({ ...(JSON.parse(body) as object), ...fields });

  it.each([
    ['is missing', () => undefined],
    ['has a later build time than was signed', edit({ builtAt: START + 1 })],
    ['names another digest', edit({ digest: `sha256:${'e'.repeat(64)}` })],
    ['has another signature', edit({ mac: 'f'.repeat(64) })],
    ['has no build time', edit({ builtAt: undefined })],
    ['has a build time that is no number', edit({ builtAt: String(START) })],
    ['is not JSON', () => 'not a record'],
  ] as [string, (body: string) => string | undefined][])(
    'that %s costs a full build',
    async (_name, change) => {
      await deploy();
      sam.outside = 'second';
      rewrite(change);
      expect(cost(await deploy())).toEqual(FULL);
    }
  );

  it('that is genuine but has a build time in the future costs a full build', async () => {
    await deploy();
    sam.outside = 'second';
    now -= MINUTE;
    expect(cost(await deploy())).toEqual(FULL);
  });

  it('that is the genuine, recent record of another image costs a full build', async () => {
    await deploy();
    sam.outside = 'second';
    const records = dated();
    for (const [index, [key]] of records.entries())
      bucket.set(key, records[(index + 1) % records.length][1]);
    expect(cost(await deploy())).toEqual(FULL);
  });

  it('that is another record, signed without a time, costs a full build', async () => {
    await deploy();
    const undated = [...bucket].filter(([, body]) => !('builtAt' in JSON.parse(body)));
    sam.outside = 'second';
    for (const [key] of dated()) bucket.set(key, undated[0][1]);
    expect(cost(await deploy())).toEqual(FULL);
  });

  it('that main wrote, without a time, still matches strictly and never the rule', async () => {
    const first = await deploy(strict);
    now += HOUR;
    const same = await deploy();
    expect(cost(same)).toEqual(NOTHING);
    expect(same.images).toEqual(first.images);
    // New binaries are appended as on main. The base's age is unknown, so nothing is dated.
    expect((await deploy({ binaries: 'v2' })).labels[1]).toBe(
      'vmagentcontainer appended binaries-changed'
    );
    expect(dated()).toEqual([]);
    sam.outside = 'second';
    expect(cost(await deploy({ binaries: 'v2' }))).toEqual(FULL);
  });
});

describe('the other reasons to build in full stay, in staging mode', () => {
  it('a rollout that failed', async () => {
    await deploy();
    sam.outside = 'second';
    const failed = await sam.deploy({
      stagingMode: true,
      files: { [SANDBOX_SCRIPT]: 'changed' },
      rollout: 'failed',
    });
    expect(failed.error).toBeDefined();
    now += HOUR;
    const next = await deploy({ files: { [SANDBOX_SCRIPT]: 'changed' } });
    expect(cost(next)).toEqual({ builds: 1, appends: 0, pushes: 1, rollouts: 1 });
    expect(next.labels[0]).toBe('sandboxdo built rollout-failed');
    expect(next.images.SandboxDO).not.toBe(failed.images.SandboxDO);
  });

  it('a rollout that failed, also when the image that replaced it could not be recorded', async () => {
    const failed = await sam.deploy({ stagingMode: true, rollout: 'failed' });
    expect(failed.error).toBeDefined();
    sam.outside = 'second';
    state.write = (body) => {
      if ((JSON.parse(body) as { builtAt?: number }).builtAt) throw new Error('bucket unavailable');
    };
    expect((await deploy()).labels[0]).toBe('sandboxdo built rollout-failed');
    state.write = () => undefined;
    sam.outside = 'third';
    // New binaries: neither the failed image nor its layers may be used.
    const next = await deploy({ binaries: 'v2' });
    expect(next.labels.slice(0, 2)).toEqual([
      'sandboxdo built inputs-changed',
      'vmagentcontainer built inputs-changed',
    ]);
    expect(next.images.SandboxDO).not.toBe(failed.images.SandboxDO);
  });

  it('an image the registry no longer has', async () => {
    await deploy();
    sam.outside = 'second';
    sam.emptyRegistry();
    const next = await deploy({ binaries: 'v2' });
    expect(next.builds).toBe(3);
    expect(next.labels[1]).toBe('vmagentcontainer built append-failed');
  });
});

describe('CONTAINER_IMAGE_STAGING_MAX_AGE_MS', () => {
  const env = (value: number) => ({ CONTAINER_IMAGE_STAGING_MAX_AGE_MS: String(value) });

  it('shortens the age', async () => {
    await deploy();
    sam.outside = 'second';
    now += HOUR;
    expect(cost(await deploy({ env: env(HOUR + 1) }))).toEqual(NOTHING);
    expect(cost(await deploy({ env: env(HOUR) }))).toEqual(FULL);
  });

  it('cannot raise it: such a deploy builds every image in full', async () => {
    await deploy();
    now += HOUR;
    expect((await deploy({ env: env(24 * HOUR + 1) })).builds).toBe(3);
  });
});
