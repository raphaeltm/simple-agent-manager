import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveCheckoutImages } from './container-image-reuse';

const { buckets } = vi.hoisted(() => ({ buckets: new Map<string, Map<string, Buffer>>() }));
vi.mock('./installer-build-cache.mjs', async (original) => ({
  ...(await original<object>()),
  r2CacheStore: ({ bucket }: { bucket: string }) => {
    const objects = buckets.get(bucket) ?? new Map<string, Buffer>();
    buckets.set(bucket, objects);
    return {
      async get(key: string, file: string) {
        const value = objects.get(key);
        if (value) writeFileSync(file, value);
        return Boolean(value);
      },
      put: async (key: string, file: string) => void objects.set(key, readFileSync(file)),
    };
  },
}));

const ACCOUNT = 'a'.repeat(32);
const NAME = 'sam-api-prod-composebuildercontainer-production';
const REPOSITORY = `registry.cloudflare.com/${ACCOUNT}/${NAME}`;
const BUILT = `${REPOSITORY}@sha256:${'b'.repeat(64)}`;
/** What Docker makes of the same Dockerfile when it does not use its layer cache. */
const REBUILT = `${REPOSITORY}@sha256:${'d'.repeat(64)}`;
const APPENDED = `${REPOSITORY}@sha256:${'c'.repeat(64)}`;
const BINARY = 'apps/api/container-artifacts/sam-builder-linux-amd64';

/** The step as a deploy runs it. Stand-ins: the state bucket, the Cloudflare API and the tools. */
describe('resolveCheckoutImages across deploys', () => {
  let root: string;
  let rollout: { status: string; applicationImage: string; targetImage: string };
  const tool = (name: string, body: string) => {
    const path = join(root, 'bin', name);
    writeFileSync(path, `#!/bin/sh\necho "${name} $1" >> "${root}/calls"\n${body}\n`);
    chmodSync(path, 0o755);
  };
  const ran = (call: string) =>
    readFileSync(join(root, 'calls'), 'utf8')
      .split('\n')
      .filter((line) => line === call).length;

  const table = (name: string) =>
    `[[${name}]]\nclass_name = "ComposeBuilderContainer"\nimage = "./Dockerfile.compose-builder"\n`;
  /** One deploy from a fresh checkout; returns what it decided and what Wrangler will deploy. */
  const deploy = async () => {
    const toml = join(root, 'apps/api/wrangler.toml');
    const decisions = join(root, 'decisions.json');
    writeFileSync(toml, table('containers') + table('env.production.containers'));
    await resolveCheckoutImages(root, {
      CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
      CLOUDFLARE_API_TOKEN: 'token',
      API_WORKER_NAME: 'sam-api-prod',
      DEPLOY_ENV: 'production',
      PULUMI_STATE_BUCKET: 'state',
      PULUMI_CONFIG_PASSPHRASE: 'state-passphrase-for-this-test',
      CONTAINER_IMAGE_DECISIONS_FILE: decisions,
    });
    const [{ outcome, cause, reference }] = JSON.parse(readFileSync(decisions, 'utf8'));
    expect(readFileSync(toml, 'utf8')).toContain(`image = "${reference}"`);
    return [outcome, cause, reference];
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'sam-checkout-images-'));
    mkdirSync(join(root, 'bin'));
    mkdirSync(join(root, 'apps/api/container-artifacts'), { recursive: true });
    writeFileSync(join(root, BINARY), 'one');
    writeFileSync(
      join(root, 'apps/api/Dockerfile.compose-builder'),
      `FROM debian@sha256:${'0'.repeat(64)}\nCOPY container-artifacts/sam-builder-linux-amd64 /usr/local/bin/sam-builder\n`
    );
    tool('pnpm', `echo '{"password":"registry-password"}'`);
    tool(
      'docker',
      `case "$1 $2" in
  build*) case "$*" in *--no-cache*) echo '["${REBUILT}"]';; *) echo '["${BUILT}"]';; esac > "${root}/built";;
  "image inspect") cat "${root}/built";;
  "manifest inspect") echo "{\\"Descriptor\\":{\\"digest\\":\\"\${4#*@}\\"}}";;
esac`
    );
    tool('crane', `echo "${APPENDED}"`);
    rollout = { status: 'completed', applicationImage: BUILT, targetImage: BUILT };
    vi.stubEnv('PATH', `${join(root, 'bin')}:${process.env.PATH}`);
    vi.stubGlobal('fetch', async (url: string) => {
      const result = url.endsWith('/containers/applications')
        ? [
            {
              id: 'app',
              name: NAME,
              version: 2,
              configuration: { image: rollout.applicationImage },
            },
          ]
        : rollout.status === 'none'
          ? []
          : [
              {
                id: 'rollout',
                status: rollout.status,
                target_version: 2,
                target_configuration: { image: rollout.targetImage },
                steps: [{ status: 'completed', step_size: { percentage: 100 } }],
              },
            ];
      return Response.json({ success: true, result });
    });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    buckets.clear();
    rmSync(root, { recursive: true, force: true });
  });

  it('builds once, reuses that image, and appends only a changed binary', async () => {
    expect(await deploy()).toEqual(['built', 'inputs-changed', BUILT]);
    expect(await deploy()).toEqual(['reused', 'inputs-unchanged', BUILT]);
    writeFileSync(join(root, BINARY), 'two');
    expect(await deploy()).toEqual(['appended', 'binaries-changed', APPENDED]);
    expect(await deploy()).toEqual(['reused', 'inputs-unchanged', APPENDED]);
    expect([ran('docker build'), ran('crane append')]).toEqual([1, 1]);
    expect([...buckets.keys()]).toEqual(['state']);
  });

  it.each([
    ['failed', { status: 'failed' }],
    ['never started', { targetImage: APPENDED }],
    ['is missing', { status: 'none' }],
  ])('builds an image with another digest when the latest rollout %s', async (_name, latest) => {
    await deploy();
    Object.assign(rollout, latest);
    // The digest the application already names would start no rollout.
    expect(rollout.applicationImage).toBe(BUILT);
    expect(await deploy()).toEqual(['built', 'rollout-failed', REBUILT]);
    expect(ran('docker build')).toBe(2);
    Object.assign(rollout, {
      status: 'completed',
      applicationImage: REBUILT,
      targetImage: REBUILT,
    });
    expect(await deploy()).toEqual(['reused', 'inputs-unchanged', REBUILT]);
  });
});
