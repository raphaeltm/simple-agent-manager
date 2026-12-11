// Runs the builder container's Node supervisor (source text, `node -e` in the container)
// in a VM context with stubbed fs, child_process and http, and drives its service-bundle
// step through the same /status and /service-bundle routes the builder reads.
import { EventEmitter } from 'node:events';
import { createContext, runInContext } from 'node:vm';

import { describe, expect, it } from 'vitest';

import { BUILDER_SUPERVISOR } from '../src/service/builder-supervisor';

const BUNDLE = '/sam/job/service-bundle.js';
const SCRIPT = '/sam/source/apps/installer/scripts/service-artifact.mjs';

function supervisor(env: Record<string, string>, files: Record<string, string>) {
  const spawned: {
    command: string;
    args: string[];
    options: Record<string, unknown>;
    child: EventEmitter;
  }[] = [];
  let handler: ((req: unknown, res: unknown) => void) | undefined;
  const fs = {
    mkdirSync: () => undefined,
    writeFileSync: () => undefined,
    existsSync: (path: string) => path in files,
    statSync: (path: string) => {
      if (!(path in files)) throw new Error('ENOENT');
      return { size: files[path]!.length };
    },
    readFileSync: (path: string) => {
      if (!(path in files)) throw new Error('ENOENT');
      return files[path];
    },
  };
  const childProcess = {
    spawn: (command: string, args: string[], options: Record<string, unknown>) => {
      const child = Object.assign(new EventEmitter(), { pid: 4242, kill: () => true });
      spawned.push({ command, args, options, child });
      return child;
    },
    execFileSync: () => undefined,
  };
  const http = {
    createServer: (h: typeof handler) => {
      handler = h;
      return { listen: () => undefined };
    },
  };
  const modules: Record<string, unknown> = {
    'node:fs': fs,
    'node:child_process': childProcess,
    'node:http': http,
    'node:readline': { createInterface: () => new EventEmitter() },
  };
  const context = createContext({
    require: (name: string) => modules[name],
    process: {
      env: { SAM_JOB_NONCE: 'nonce', ...env },
      execPath: '/usr/bin/node',
      kill: () => true,
    },
    setTimeout,
    clearTimeout,
    console,
  });
  runInContext(BUILDER_SUPERVISOR, context);
  const processEnv = (context as { process: { env: Record<string, string> } }).process.env;
  const status = () =>
    new Promise<Record<string, unknown>>((resolve) => {
      handler!(
        { method: 'GET', url: '/status', headers: { authorization: 'Bearer nonce' } },
        { writeHead: () => undefined, end: (body: string) => resolve(JSON.parse(body)) }
      );
    });
  return {
    spawned,
    status,
    processEnv,
    /** The engine run finishing: the bundle step runs only after a successful deploy. */
    bundle: () => (context as { bundleService: () => void }).bundleService(),
  };
}

describe('the builder supervisor’s service-bundle step', () => {
  it('builds the deployed commit’s bundle with no credentials, then reports it ready', async () => {
    const s = supervisor(
      {
        CF_API_TOKEN: 'private-deployment-token',
        SAM_SERVICE_BUNDLE_DEADLINE: String(Date.now() + 600000),
      },
      {
        [SCRIPT]: '',
        [BUNDLE + '.json']: JSON.stringify({
          version: 'a'.repeat(64),
          sha256: 'b'.repeat(64),
          bytes: 9,
        }),
      }
    );
    s.bundle();
    expect((await s.status()).state).toBe('running');
    const build = s.spawned.at(-1)!;
    expect(build.args).toEqual([SCRIPT, BUNDLE]);
    expect(JSON.stringify(build.options.env)).not.toContain('private-');
    build.child.emit('close', 0);
    expect(await s.status()).toMatchObject({
      state: 'completed',
      serviceBundle: { status: 'ready', version: 'a'.repeat(64), sha256: 'b'.repeat(64), bytes: 9 },
    });
  });

  it('completes the deploy without a bundle when too little time is left before the job deadline', async () => {
    const s = supervisor(
      { SAM_SERVICE_BUNDLE_DEADLINE: String(Date.now() + 10000) },
      { [SCRIPT]: '' }
    );
    const before = s.spawned.length;
    s.bundle();
    expect(s.spawned.length).toBe(before);
    expect(await s.status()).toMatchObject({
      state: 'completed',
      serviceBundle: { status: 'failed' },
    });
  });

  it('reports a source without the bundle script as unavailable', async () => {
    const s = supervisor({}, {});
    s.bundle();
    expect(await s.status()).toMatchObject({
      state: 'completed',
      serviceBundle: { status: 'unavailable' },
    });
  });

  it('keeps the deploy completed when the bundle build fails', async () => {
    const s = supervisor({}, { [SCRIPT]: '' });
    s.bundle();
    s.spawned.at(-1)!.child.emit('close', 1);
    expect(await s.status()).toMatchObject({
      state: 'completed',
      serviceBundle: { status: 'failed' },
    });
  });
});

describe('the builder supervisor’s source step', () => {
  it('drops the internal repo read token from its environment once the source step ends', async () => {
    const s = supervisor(
      {
        SAM_SOURCE_COMMIT: 'a'.repeat(40),
        SAM_SOURCE_REMOTE: `https://${'c'.repeat(32)}.artifacts.cloudflare.net/git/default/x-source.git`,
        SAM_SOURCE_TOKEN: 'art_v2_x_private-read-token',
      },
      {}
    );
    expect(s.processEnv.SAM_SOURCE_TOKEN).toBe('art_v2_x_private-read-token');
    // OS tools installed: the source step runs (and, in this sandbox, cannot load its modules).
    s.spawned[0]!.child.emit('close', 0);
    for (let attempt = 0; attempt < 50 && (await s.status()).state === 'running'; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await s.status()).toMatchObject({ state: 'failed', failure: { step: 'source' } });
    expect(s.processEnv).not.toHaveProperty('SAM_SOURCE_TOKEN');
    // No later process is started with it: the engine is never spawned on a failed source step.
    expect(JSON.stringify(s.spawned.map((entry) => entry.options))).not.toContain(
      'private-read-token'
    );
  });
});
