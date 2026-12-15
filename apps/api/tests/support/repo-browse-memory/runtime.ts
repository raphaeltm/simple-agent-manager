import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

import { gitBinary } from '../../../../../scripts/deploy/check-staging-do-migrations.mjs';
import { runCgiProcess } from './cgi-process';

const require = createRequire(import.meta.url);
const wranglerPackage = require.resolve('wrangler/package.json');
const wranglerBin = resolve(dirname(wranglerPackage), require(wranglerPackage).bin.wrangler);
const root = resolve(import.meta.dirname, '../../../../..');
const gitExecutable = gitBinary();

export async function startBrowseRuntime(bindings: Record<string, string> = {}) {
  await mkdir(resolve(root, '.tmp'), { recursive: true });
  const scratch = await mkdtemp(resolve(root, '.tmp/repo-browse-memory-'));
  const bundle = resolve(scratch, 'bundle');
  const auth = resolve(import.meta.dirname, 'auth.ts');
  const config = resolve(scratch, 'wrangler.json');
  await writeFile(
    config,
    JSON.stringify({
      name: 'repo-browse-memory',
      main: resolve(import.meta.dirname, 'entry.ts'),
      compatibility_date: '2026-12-01',
      compatibility_flags: ['nodejs_compat'],
      alias: {
        '../../middleware/auth': auth,
        '../../middleware/project-auth': auth,
        './_helpers': auth,
        '@simple-agent-manager/repo-hosting': resolve(root, 'packages/repo-hosting/src/index.ts'),
        '@simple-agent-manager/repo-hosting/ports': resolve(
          root,
          'packages/repo-hosting/src/ports.ts'
        ),
      },
    })
  );
  execFileSync(
    process.execPath,
    [wranglerBin, 'deploy', '--dry-run', '--config', config, '--outdir', bundle],
    {
      cwd: resolve(root, 'apps/api'),
      stdio: 'pipe',
      timeout: 60_000,
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
    }
  );
  let fixture = 'normal';
  const wireBytes = new Map<string, number>();
  let requests = 0;
  let hold: Promise<void> | undefined;
  const runtime = new Miniflare(
    convertV4MiniflareOptions({
      modules: (await readdir(bundle))
        .filter((name) => name.endsWith('.js') || name.endsWith('.wasm'))
        .map((name) => ({
          type: name.endsWith('.wasm') ? ('CompiledWasm' as const) : ('ESModule' as const),
          path: resolve(bundle, name),
        })),
      modulesRoot: bundle,
      compatibilityDate: '2026-12-01',
      compatibilityFlags: ['nodejs_compat'],
      bindings,
      inspectorPort: 0,
      d1Databases: ['DATABASE'],
      outboundService: async (request: Request) => {
        requests++;
        const selectedFixture = fixture;
        if (hold) await hold;
        const url = new URL(request.url);
        if (url.pathname === '/token-minted') return new Response('ok');
        const body = Buffer.from(await request.arrayBuffer());
        const output = await runCgiProcess(
          gitExecutable,
          ['http-backend'],
          {
            ...process.env,
            GIT_PROJECT_ROOT: scratch,
            GIT_HTTP_EXPORT_ALL: '1',
            PATH_INFO: url.pathname.replace('repo.git', selectedFixture + '.git'),
            QUERY_STRING: url.search.slice(1),
            REQUEST_METHOD: request.method,
            CONTENT_TYPE: request.headers.get('content-type') ?? '',
            CONTENT_LENGTH: String(body.length),
          },
          body
        ).catch((cause) => {
          throw new Error(
            `Git fixture transport failed: method=${request.method} path=${url.pathname} fixture=${selectedFixture} bodyBytes=${body.length}`,
            { cause }
          );
        });
        const split = output.indexOf('\r\n\r\n');
        if (split < 0) throw new Error('Git fixture returned no headers');
        const headers = new Headers();
        for (const line of output.subarray(0, split).toString().split('\r\n')) {
          const at = line.indexOf(':');
          if (at > 0) headers.set(line.slice(0, at), line.slice(at + 1).trim());
        }
        const bytes = output.subarray(split + 4);
        wireBytes.set(selectedFixture, (wireBytes.get(selectedFixture) ?? 0) + bytes.length);
        return new Response(bytes, { headers });
      },
    })
  );
  await runtime.ready;
  // Miniflare does NOT enforce the hosted 128MiB ceiling. Sample both V8 heap
  // and external/backing storage, and assert a conservative envelope ourselves.
  const inspector = await runtime.getInspectorURL();
  inspector.protocol = 'http:';
  const targets = (await (await fetch(new URL('/json', inspector))).json()) as {
    id: string;
    webSocketDebuggerUrl: string;
  }[];
  const target = targets.find((t) => t.id === 'core:user:');
  if (!target) throw new Error('Worker inspector target missing');
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise<void>((done) => socket.addEventListener('open', () => done(), { once: true }));
  let sequence = 0;
  const pending = new Map<
    number,
    (message: { result?: { usedSize: number; backingStorageSize?: number } }) => void
  >();
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data));
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  });
  const heap = () =>
    new Promise<{ result?: { usedSize: number; backingStorageSize?: number } }>((done) => {
      const id = ++sequence;
      pending.set(id, done);
      socket.send(JSON.stringify({ id, method: 'Runtime.getHeapUsage' }));
    });

  return {
    async fixture(name: string, mib: number, compressible = false, blobBytes = 1024 * 1024) {
      const directory = resolve(scratch, name + '.git');
      await mkdir(directory);
      const git = (...args: string[]) =>
        execFileSync(gitExecutable, ['-C', directory, ...args], { stdio: 'pipe' });
      git('init', '-q', '-b', 'main');
      git('config', 'user.email', 'fixture@example.com');
      git('config', 'user.name', 'Fixture');
      // Random data is incompressible; skip costly server compression so CI measures
      // Worker materialization rather than the fixture server's CPU contention.
      if (!compressible) git('config', 'pack.compression', '0');
      await writeFile(resolve(directory, 'readme.txt'), 'before\n');
      for (let i = 0; i < mib; i++)
        await writeFile(
          resolve(directory, 'blob' + i),
          compressible ? Buffer.alloc(2 * 1024 * 1024, 97) : randomBytes(blobBytes)
        );
      git('add', '.');
      git('commit', '-qm', 'base');
      git('checkout', '-qb', 'head');
      await writeFile(resolve(directory, 'readme.txt'), 'after\n');
      git('add', '.');
      git('commit', '-qm', 'head');
    },
    async dag(name: string) {
      const directory = resolve(scratch, name + '.git');
      await mkdir(directory);
      const git = (args: string[], input?: string) =>
        execFileSync(gitExecutable, ['-C', directory, ...args], { input, stdio: 'pipe' })
          .toString()
          .trim();
      git(['init', '-q', '-b', 'main']);
      git(['config', 'user.email', 'fixture@example.com']);
      git(['config', 'user.name', 'Fixture']);
      const blob = git(['hash-object', '-w', '--stdin'], 'tiny');
      let tree = git(['mktree'], `100644 blob ${blob}\tfile.txt\n`);
      // 11^4 references to one tiny subtree: a tiny pack expands past10kpaths.
      for (let depth = 0; depth < 4; depth++)
        tree = git(
          ['mktree'],
          Array.from({ length: 11 }, (_, i) => `040000 tree ${tree}\td${i}\n`).join('')
        );
      const commit = git(['commit-tree', tree], 'DAG fixture');
      git(['update-ref', 'refs/heads/main', commit]);
      git(['update-ref', 'refs/heads/head', commit]);
    },
    async textDiff(name: string, lines: number, width: number) {
      const directory = resolve(scratch, name + '.git');
      await mkdir(directory);
      const git = (...args: string[]) =>
        execFileSync(gitExecutable, ['-C', directory, ...args], { stdio: 'pipe' });
      git('init', '-q', '-b', 'main');
      git('config', 'user.email', 'fixture@example.com');
      git('config', 'user.name', 'Fixture');
      await writeFile(
        resolve(directory, 'text.txt'),
        Array.from({ length: lines }, (_, i) => 'a'.repeat(width) + i + '\n').join('')
      );
      git('add', '.');
      git('commit', '-qm', 'base');
      git('checkout', '-qb', 'head');
      await writeFile(
        resolve(directory, 'text.txt'),
        Array.from({ length: lines }, (_, i) => 'b'.repeat(width) + i + '\n').join('')
      );
      git('add', '.');
      git('commit', '-qm', 'head');
    },
    select(name: string) {
      fixture = name;
    },
    hold(value?: Promise<void>) {
      hold = value;
    },
    requests: () => requests,
    fetch: (path: string, init?: RequestInit) =>
      runtime.dispatchFetch('https://worker.test/fixture/repo/' + path, init),
    async measure(path: string) {
      const selectedFixture = fixture;
      const initial = wireBytes.get(selectedFixture) ?? 0;
      let peak = 0;
      let samples = 0;
      let sampling = true;
      const sample = (async () => {
        while (sampling) {
          const usage = await heap();
          if (
            !usage.result ||
            !Number.isFinite(usage.result.usedSize) ||
            typeof usage.result.backingStorageSize !== 'number' ||
            !Number.isFinite(usage.result.backingStorageSize)
          )
            throw new Error('Heap/backing storage measurement unavailable');
          samples++;
          if (usage.result)
            peak = Math.max(peak, usage.result.usedSize + (usage.result.backingStorageSize ?? 0));
          await new Promise((done) => setTimeout(done, 10));
        }
      })();
      try {
        const start = Date.now();
        const response = await runtime.dispatchFetch('https://worker.test/fixture/repo/' + path);
        const body = await response.json();
        sampling = false;
        await sample;
        if (samples === 0 || peak <= 0) throw new Error('No memory samples recorded');
        return {
          status: response.status,
          body,
          peak,
          wireBytes: (wireBytes.get(selectedFixture) ?? 0) - initial,
          ms: Date.now() - start,
        };
      } finally {
        sampling = false;
        await sample;
      }
    },
    async close() {
      socket.close();
      await runtime.dispose();
      await rm(scratch, { recursive: true, force: true });
    },
  };
}
