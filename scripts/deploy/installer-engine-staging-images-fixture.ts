/**
 * An installation and its Cloudflare account, for tests that run the real installer engine, and
 * the real image step in it, deploy after deploy. The account (registry, container applications,
 * state bucket) outlives a deploy; the builder's checkout does not. Stand-ins are the processes, the
 * network and the bucket. Counts what a deploy costs: builds, appends, pushes, container rollouts.
 */
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

import * as TOML from '@iarna/toml';

import { resolveCheckoutImages } from './container-image-reuse.js';
import { INSTALLATION_KEY_NAMES } from './installation-keys.js';
import {
  type EngineCheckpoint,
  type EngineEvent,
  type EngineRunner,
  type InstallerEngineConfig,
  runInstallerEngine,
} from './installer-engine.js';
import { containerImageOverrides } from './sync-wrangler-config.js';
import { containerApplicationNames } from './wait-container-rollout.js';

const repository = join(import.meta.dirname, '../..');
const ACCOUNT = 'b'.repeat(32);
const COMMIT = 'a'.repeat(40);
const WORKER = 'install-test-api-staging';
export const SANDBOX_SCRIPT = 'apps/api/scripts/codex-device-auth.mjs';
const CHECKOUT = [
  'apps/api/Dockerfile.sandbox',
  'apps/api/Dockerfile.vm-agent-container',
  'apps/api/Dockerfile.compose-builder',
  'apps/api/wrangler.toml',
  SANDBOX_SCRIPT,
  'apps/api/scripts/claude-setup-protocol.mjs',
  'apps/api/scripts/claude-setup-token.mjs',
  'apps/api/container-entrypoints/patch-acp-amp.py',
  'apps/api/container-entrypoints/vm-agent-bootstrap.sh',
  'apps/api/container-entrypoints/compose-builder.sh',
];

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const ok = (result: unknown) => Response.json({ success: true, result });

function write(path: string, content: string | Buffer, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  chmodSync(path, mode);
}

interface Application {
  id: string;
  version: number;
  image: string;
  rollout: { status: string; image: string };
}

export interface Deploy {
  /** Exactly what the service puts in the engine's config. */
  stagingMode?: true;
  /** Contents of files in the checkout that differ from this repository's. */
  files?: Record<string, string>;
  /** Source of SAM's compiled binaries. */
  binaries?: string;
  /** Extra environment of the builder. */
  env?: Record<string, string>;
  /** How this deploy's container rollouts end. */
  rollout?: 'completed' | 'failed';
}

export interface Result {
  builds: number;
  /** Builds that ignore Docker's layer cache. */
  uncached: number;
  appends: number;
  pushes: number;
  rollouts: number;
  /** Image each application runs after the deploy, by class. */
  images: Record<string, string>;
  /** What the engine stored with the job about each image. */
  labels: string[];
  events: EngineEvent[];
  error?: Error;
}

export class FakeInstallation {
  readonly directory = mkdtempSync(join(tmpdir(), 'installer-staging-images-'));
  /** Names the package versions every apt suite serves; another value is an upstream release. */
  outside = 'first';
  private readonly applications = new Map<string, Application>();
  private readonly tools = join(this.directory, 'bin');
  private readonly calls = join(this.directory, 'calls');
  private deploys = 0;

  constructor() {
    const tool = (name: string, body: string) =>
      write(
        join(this.tools, name),
        `#!/bin/sh\necho "${name} $1" >> "${this.calls}"\n${body}\n`,
        0o755
      );
    tool('pnpm', `echo '{"username":"v1","password":"registry-password"}'`);
    // No two builds have the same digest. The registry serves what was pushed, by digest.
    tool(
      'docker',
      `registry="${this.directory}/registry"; local="${this.directory}/local"
case "$1 $2" in
  build*) case "$*" in *--no-cache*) echo uncached >> "${this.calls}";; esac
    echo >> "$local-builds"; sha256sum "$local-builds" | cut -c1-64 > "$local";;
  push*) cat "$local" >> "$registry";;
  "image inspect") for image; do :; done; echo "[\\"\${image%:*}@sha256:$(cat "$local")\\"]";;
  "manifest inspect") grep -q "^\${4#*@sha256:}$" "$registry" 2>/dev/null || { echo "no such manifest" >&2; exit 1; }
    echo "{\\"Descriptor\\":{\\"digest\\":\\"\${4#*@}\\"}}";;
esac`
    );
    // crane append --base <ref> --new_layer <file> --new_tag <image>
    tool(
      'crane',
      `registry="${this.directory}/registry"
grep -q "^\${3#*@sha256:}$" "$registry" || { echo "no base" >&2; exit 1; }
digest=$( { echo "$3"; cat "$5"; } | sha256sum | cut -c1-64)
echo "$digest" >> "$registry"; echo "\${7%:*}@sha256:$digest"`
    );
    tool(
      'npm',
      `echo '{"packages":{"":{},"node_modules/'"$2"'":{"version":"1.0.0","integrity":"sha512-x"}}}' > package-lock.json`
    );
  }

  get path() {
    return `${this.tools}${delimiter}${process.env.PATH}`;
  }

  /** `docker build` runs of all deploys so far. */
  get buildsStarted(): number {
    const builds = join(this.directory, 'local-builds');
    return existsSync(builds) ? readFileSync(builds, 'utf8').length : 0;
  }

  /** The registry loses every image. */
  emptyRegistry() {
    write(join(this.directory, 'registry'), '');
  }

  private ran(call: string): number {
    return readFileSync(this.calls, 'utf8')
      .split('\n')
      .filter((line) => line === call).length;
  }

  /** The Cloudflare API, the deployed application and the package sources. */
  readonly fetch = async (url: string): Promise<Response> => {
    if (url.endsWith('/containers/applications'))
      return ok(
        [...this.applications].map(([name, { id, version, image }]) => ({
          id,
          name,
          version,
          configuration: { image },
        }))
      );
    const app = /\/containers\/applications\/([^/]+)\/rollouts$/.exec(url)?.[1];
    if (app) {
      const found = [...this.applications.values()].find(({ id }) => id === app) as Application;
      return ok([
        {
          id: `${app}-rollout-${found.version}`,
          status: found.rollout.status,
          target_version: found.version,
          target_configuration: { image: found.rollout.image },
          steps: [{ status: 'completed', step_size: { percentage: 100 } }],
        },
      ]);
    }
    if (/\/dists\/[^/]+\/InRelease$/.test(url))
      return new Response(
        [
          'SHA256:',
          ...['main', 'restricted', 'universe', 'multiverse'].map(
            (component) => ` ${sha256(this.outside)} 100 ${component}/binary-amd64/Packages`
          ),
        ].join('\n')
      );
    if (url.endsWith('/secrets'))
      return ok(INSTALLATION_KEY_NAMES.map((name) => ({ name, type: 'secret_text' })));
    if (url.endsWith('/d1/database/primary-id/query')) return ok([{ results: [] }]);
    if (url.endsWith('/workers/subdomain'))
      return Response.json({ result: { subdomain: 'install-test' } });
    if (url.endsWith('/deployments'))
      return ok({ deployments: [{ versions: [{ version_id: 'v1', percentage: 100 }] }] });
    if (url.endsWith('/versions/v1')) return ok({ annotations: { 'workers/tag': COMMIT } });
    if (url.endsWith('/pages/projects/web-project'))
      return ok({
        canonical_deployment: {
          deployment_trigger: { metadata: { commit_hash: COMMIT } },
          latest_stage: { name: 'deploy', status: 'success' },
        },
      });
    if (url.endsWith('/assets/app.js'))
      return new Response('app', { headers: { 'content-type': 'application/javascript' } });
    if (url.startsWith('https://app.example.org'))
      return new Response('<div id="root"></div><script src="/assets/app.js"></script>', {
        headers: { 'content-type': 'text/html' },
      });
    if (url.endsWith('/api/setup/status'))
      return Response.json({ open: true, tokenConfigured: true });
    if (url.endsWith('/health')) return Response.json({ status: 'healthy' });
    return new Response(`body of ${url}`);
  };

  /** Wrangler: an application whose image is unchanged gets no rollout. */
  private wranglerDeploy(root: string, rollout: string): number {
    const toml = readFileSync(join(root, 'apps/api/wrangler.toml'), 'utf8');
    const names = containerApplicationNames(toml, WORKER, 'staging');
    const { env } = TOML.parse(toml) as unknown as {
      env: { staging: { containers: { image: string }[] } };
    };
    let started = 0;
    for (const [index, { image }] of env.staging.containers.entries()) {
      if (!image.includes('@sha256:')) throw new Error(`Wrangler would build ${image}`);
      const app = this.applications.get(names[index]) as Application;
      if (app.image === image) continue;
      started++;
      app.image = image;
      app.version++;
      app.rollout = { status: rollout, image };
    }
    return started;
  }

  private make(root: string, args: string[], binaries: string) {
    const line = args.join(' ');
    const build = (names: string[]) => {
      for (const name of names) write(join(root, name), `${name} ${binaries}`, 0o755);
    };
    if (line.includes('packages/cli'))
      build(
        ['linux-amd64', 'linux-arm64', 'darwin-amd64', 'darwin-arm64']
          .map((name) => `packages/cli/bin/sam-${name}`)
          .concat('packages/cli/bin/version.json')
      );
    else if (!line.includes('prepare-container'))
      build(['amd64', 'arm64'].map((name) => `packages/vm-agent/bin/vm-agent-linux-${name}`));
    else {
      const out = 'apps/api/container-artifacts';
      build([`${out}/vm-agent-linux-amd64`, `${out}/sam-builder-linux-amd64`]);
      const agent = readFileSync(join(root, out, 'vm-agent-linux-amd64'));
      write(
        join(root, out, 'vm-agent-version.json'),
        JSON.stringify({
          version: sha256(binaries).slice(0, 40),
          buildDate: 'unknown',
          sha256: `sha256:${sha256(agent)}`,
        })
      );
      cpSync(
        join(repository, 'packages/vm-agent/internal/acp/opencode_install.sh'),
        join(root, out, 'install-opencode.sh')
      );
    }
  }

  async deploy(job: Deploy = {}): Promise<Result> {
    const root = join(this.directory, `checkout-${++this.deploys}`);
    for (const path of CHECKOUT) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      cpSync(join(repository, path), join(root, path));
    }
    for (const [path, content] of Object.entries(job.files ?? {})) write(join(root, path), content);
    mkdirSync(join(root, '.wrangler'));
    write(this.calls, '');
    const tomlPath = join(root, 'apps/api/wrangler.toml');
    const source = readFileSync(tomlPath, 'utf8');
    const { containers } = TOML.parse(source) as unknown as {
      containers: { class_name: string; image: string }[];
    };
    const names = containerApplicationNames(source, WORKER, 'staging');
    // An installation that has been running: a rollout delivered the image of every application.
    if (!this.applications.size)
      for (const [index, name] of names.entries())
        this.applications.set(name, {
          id: `app-${index}`,
          version: 1,
          image: 'before',
          rollout: { status: 'completed', image: 'before' },
        });
    const binaries = job.binaries ?? 'v1';
    let rollouts = 0;
    const respond = async (executable: string, args: string[], env: NodeJS.ProcessEnv) => {
      const line = args.join(' ');
      if (executable === 'make') this.make(root, args, binaries);
      if (executable === 'go') return 'go version go1.26.12 linux/amd64';
      if (executable === 'git') {
        // The trees the build cache keys the CLI by.
        if (args.some((arg) => arg.startsWith('HEAD:')))
          return `${sha256(binaries).slice(0, 40)}\n`;
        return args.includes('HEAD') ? `${COMMIT}\n` : '';
      }
      if (line === 'build-local-codex') {
        const out = join(root, 'apps/api/container-artifacts');
        write(join(out, 'codex-runtime-linux-amd64.tar.gz'), 'archive');
        cpSync(
          join(repository, 'packages/vm-agent/internal/acp/codex_runtime_installer.sh'),
          join(out, 'install-codex-runtime.sh')
        );
      }
      if (line.includes('resolve-vm-agent-release.sh'))
        return `release=${sha256(binaries).slice(0, 40)}\nbuild_date=unknown\n`;
      if (line.includes('stack ls')) return '[{"name":"staging"}]';
      if (line.includes('stack output'))
        return JSON.stringify({
          r2Name: 'install-test-staging-assets',
          cloudflareAccountId: ACCOUNT,
          d1DatabaseId: 'primary-id',
          observabilityD1DatabaseId: 'obs-id',
          pagesName: 'web-project',
          d1DatabaseName: 'primary-db',
          observabilityD1DatabaseName: 'obs-db',
        });
      if (line.includes('sync-wrangler-config.ts')) {
        const overrides = containerImageOverrides(env.SAM_CONTAINER_IMAGE_OVERRIDES);
        const generated = containers.map(
          ({ class_name, image }) =>
            `\n[[env.staging.containers]]\nclass_name = "${class_name}"\nimage = "${overrides[class_name] ?? image}"\n`
        );
        writeFileSync(tomlPath, source + generated.join(''));
      }
      if (line.includes('install-uv.sh'))
        write(join(args[1], 'uv'), '#!/bin/sh\necho "mistral-vibe==2.25.8"\n', 0o755);
      if (line.includes('container-image-reuse.ts')) await resolveCheckoutImages(root, env);
      if (line.includes('@simple-agent-manager/api exec wrangler deploy'))
        rollouts += this.wranglerDeploy(root, job.rollout ?? 'completed');
      return '';
    };
    const runner: EngineRunner = {
      run: (command, options) => respond(command.executable, command.args, options.env),
      request: this.fetch,
      sleep: async () => undefined,
    };
    const config: InstallerEngineConfig = {
      ownerEmail: 'owner@example.org',
      workersDev: { action: 'preserve', subdomain: 'install-test' },
      schemaVersion: 1,
      sourceCommit: COMMIT,
      accountId: ACCOUNT,
      zoneId: 'c'.repeat(32),
      baseDomain: 'example.org',
      zoneName: 'example.org',
      environment: 'staging',
      prefix: 'install-test',
      codexBuild: { executable: 'bash', args: ['build-local-codex'] },
      codexPublish: { executable: 'bash', args: ['publish-local-codex'] },
      healthAttempts: 1,
      ...(job.stagingMode ? { stagingMode: job.stagingMode } : {}),
    };
    let checkpoint: EngineCheckpoint | undefined;
    let error: Error | undefined;
    const events: EngineEvent[] = [];
    try {
      await runInstallerEngine(config, {
        root,
        runner,
        environment: {
          CONTAINER_ROLLOUT_TIMEOUT_MS: '200',
          CF_API_TOKEN: 'secret-deploy-token',
          CF_RUNTIME_API_TOKEN: 'secret-runtime-token',
          R2_ACCESS_KEY_ID: 'secret-access-key',
          R2_SECRET_ACCESS_KEY: 'secret-r2-key',
          PULUMI_CONFIG_PASSPHRASE: 'secret-state-installation-one',
          ...job.env,
        },
        save: (state) => {
          checkpoint = structuredClone(state);
        },
        emit: (event) => events.push(event),
        // Compiled files always come from `make` here.
        buildCache: () => ({ get: async () => false, put: async () => undefined }),
      });
    } catch (caught) {
      error = caught as Error;
    }
    const builds = this.ran('docker build');
    const appends = this.ran('crane append');
    return {
      builds,
      uncached: this.ran('uncached'),
      appends,
      pushes: this.ran('docker push') + appends,
      rollouts,
      images: Object.fromEntries(
        containers.map(({ class_name }, index) => [
          class_name,
          (this.applications.get(names[index]) as Application).image,
        ])
      ),
      labels: (checkpoint?.timings?.commands ?? [])
        .map(({ label }) => label)
        .filter((label) => label.startsWith('container-image '))
        .map((label) => label.slice('container-image '.length)),
      events,
      error,
    };
  }
}
