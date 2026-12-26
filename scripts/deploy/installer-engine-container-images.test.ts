import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveCheckoutImages } from './container-image-reuse';
import { resolveContainerImages } from './installer-engine-container-images';
import type { EngineRunner, EngineTimings } from './installer-engine-contract';
import { type validateEngineConfig } from './installer-engine-contract';

const ACCOUNT = 'a'.repeat(32);
const image = (name: string) =>
  `registry.cloudflare.com/${ACCOUNT}/sam-api-prod-${name}-prebuilt@sha256:${'b'.repeat(64)}`;
const CLASSES = ['SandboxDO', 'VmAgentContainer'];

/** The engine step with the real reuse script behind it; only the processes are stand-ins. */
describe('resolveContainerImages with the real reuse step', () => {
  let root: string;
  let recorded: EngineTimings['commands'];
  let events: Array<{ status: string }>;
  let ran: string[];
  let uvBin: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'sam-engine-images-'));
    mkdirSync(join(root, 'apps/api'), { recursive: true });
    mkdirSync(join(root, '.wrangler/installer-engine'), { recursive: true });
    const containers = (table: string) =>
      CLASSES.map((name) => `[[${table}]]\nclass_name = "${name}"\nimage = "./Dockerfile.x"\n`);
    writeFileSync(
      join(root, 'apps/api/wrangler.toml'),
      [...containers('containers'), ...containers('env.production.containers')].join('')
    );
    // An installer the key cannot cover, so the decision needs no network or Docker.
    writeFileSync(join(root, 'apps/api/Dockerfile.x'), 'FROM scratch\nRUN pip install x\n');
    recorded = [];
    events = [];
    ran = [];
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  const step = (imported: Record<string, string>, reuse = resolveCheckoutImages) => {
    const runner: EngineRunner = {
      request: () => Promise.reject(new Error('no request expected')),
      sleep: async () => undefined,
      async run(command, options) {
        ran.push(command.args.join(' '));
        if (command.args.includes('scripts/deploy/container-image-reuse.ts')) {
          uvBin = options.env.UV_BIN;
          await reuse(options.cwd, options.env);
        }
        return '';
      },
    };
    return resolveContainerImages({
      config: { environment: 'production' } as ReturnType<typeof validateEngineConfig>,
      runner,
      root,
      env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: 'token' },
      worker: 'sam-api-prod',
      imported,
      record: (command) => recorded.push(command),
      emit: (event) => events.push(event as { status: string }),
    });
  };

  it('reads the decisions the script really writes', async () => {
    expect(await step({})).toEqual({});
    expect(events).toEqual([]);
    expect(recorded.map(({ label }) => label)).toEqual(
      CLASSES.map(
        (name) => `container-image ${name.toLowerCase()} rebuild-by-wrangler inputs-not-keyable`
      )
    );
  });

  it('installs uv and hands it to the script, which cannot key the VM-agent image without it', async () => {
    await step({});
    const directory = /^scripts\/deploy\/install-uv\.sh (\/\S+)$/.exec(ran[0])?.[1];
    expect(directory).toBeTruthy();
    expect(uvBin).toBe(`${directory}/uv`);
  });

  it.each(['reused', 'appended', 'built'])('deploys an image the script %s', async (outcome) => {
    const decision = { className: 'SandboxDO', outcome, cause: 'inputs-changed', seconds: 2 };
    const references = await step({}, async (_root, env) =>
      writeFileSync(
        env.CONTAINER_IMAGE_DECISIONS_FILE ?? '',
        JSON.stringify([{ ...decision, reference: image('sandboxdo') }])
      )
    );
    expect(references).toEqual({ SandboxDO: image('sandboxdo') });
    expect(events).toEqual([]);
    expect(recorded).toEqual([
      {
        phase: 'bootstrap-api-tail',
        label: `container-image sandboxdo ${outcome} inputs-changed`,
        ms: 2000,
      },
    ]);
  });

  it('resolves the images a publisher did not provide and keeps the ones it did', async () => {
    const imported = { SandboxDO: image('sandboxdo') };
    expect(await step(imported)).toEqual(imported);
    expect(recorded.map(({ label }) => label)).toEqual([
      'container-image vmagentcontainer rebuild-by-wrangler inputs-not-keyable',
    ]);
    const generated = readFileSync(join(root, 'apps/api/wrangler.toml'), 'utf8');
    expect(generated.split(imported.SandboxDO)).toHaveLength(2);
  });

  it('runs nothing when every image was published', async () => {
    const imported = { SandboxDO: image('sandboxdo'), VmAgentContainer: image('vmagentcontainer') };
    expect(await step(imported)).toEqual(imported);
    expect(ran).toEqual([]);
  });

  it('lets Wrangler build when the step fails after it pinned an image', async () => {
    const toml = join(root, 'apps/api/wrangler.toml');
    const before = readFileSync(toml, 'utf8');
    const references = await step({}, async (cwd, env) => {
      // The images are pinned, then the decisions cannot be written.
      await resolveCheckoutImages(cwd, {
        ...env,
        SAM_CONTAINER_IMAGE_OVERRIDES: JSON.stringify({ SandboxDO: image('sandboxdo') }),
        CONTAINER_IMAGE_DECISIONS_FILE: join(root, 'missing/decisions.json'),
      }).finally(() => expect(readFileSync(toml, 'utf8')).toContain(image('sandboxdo')));
    });
    expect(references).toEqual({});
    expect(events).toEqual([expect.objectContaining({ status: 'failed' })]);
    expect(readFileSync(toml, 'utf8')).toBe(before);
  });

  it('keeps the published images when the step fails', async () => {
    rmSync(join(root, 'apps/api/Dockerfile.x'));
    const imported = { SandboxDO: image('sandboxdo') };
    expect(await step(imported)).toEqual(imported);
    expect(events).toEqual([expect.objectContaining({ status: 'failed' })]);
  });
});
