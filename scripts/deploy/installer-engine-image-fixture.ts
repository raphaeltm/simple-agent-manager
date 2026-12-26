/**
 * An established installation and its Cloudflare account, for tests that run the real installer
 * engine repeatedly. The account (registry, container applications, build cache) outlives a job;
 * the builder (checkout, Docker's local images) does not, as in production. Counts what costs a
 * deploy its time: image builds, pushes and container rollouts.
 */
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { INSTALLATION_KEY_NAMES } from './installation-keys.js';
import {
  type BuildCacheStore,
  type EngineCheckpoint,
  EngineCommandFailure,
  type EngineEvent,
  type EngineRunner,
  type InstallerEngineConfig,
  runInstallerEngine,
} from './installer-engine.js';
import { containerImageOverrides } from './sync-wrangler-config.js';

const repository = join(import.meta.dirname, '../..');
const ACCOUNT = 'b'.repeat(32);
const WORKER = 'install-test-api-staging';
const REGISTRY = `registry.cloudflare.com/${ACCOUNT}`;
const DOCKERFILES = {
  SandboxDO: 'Dockerfile.sandbox',
  VmAgentContainer: 'Dockerfile.vm-agent-container',
  ComposeBuilderContainer: 'Dockerfile.compose-builder',
};
export const SECRETS = {
  CF_API_TOKEN: 'secret-deploy-token',
  CF_RUNTIME_API_TOKEN: 'secret-runtime-token',
  R2_ACCESS_KEY_ID: 'secret-access-key',
  R2_SECRET_ACCESS_KEY: 'secret-r2-key',
  PULUMI_CONFIG_PASSPHRASE: 'secret-state-installation-one',
};
export const REGISTRY_PASSWORD = 'secret-registry-password';

export const config: InstallerEngineConfig = {
  ownerEmail: 'owner@example.org',
  workersDev: { action: 'preserve', subdomain: 'install-test' },
  schemaVersion: 1,
  sourceCommit: 'a'.repeat(40),
  accountId: ACCOUNT,
  zoneId: 'c'.repeat(32),
  baseDomain: 'example.org',
  zoneName: 'example.org',
  environment: 'staging',
  prefix: 'install-test',
  codexBuild: { executable: 'bash', args: ['build-local-codex'] },
  codexPublish: { executable: 'bash', args: ['publish-local-codex'] },
  healthAttempts: 1,
};

interface Application {
  id: string;
  version: number;
  image: string;
  rollouts: { id: string; status: string; target_version: number }[];
}
interface Job {
  /** Source of this deploy: an edit to the sandbox script or the VM agent's sources. */
  sandboxScript?: string;
  vmAgent?: string;
  passphrase?: string;
  config?: Partial<InstallerEngineConfig>;
  /** Extra settings in the builder's environment. */
  env?: Record<string, string>;
  checkpoint?: EngineCheckpoint;
  /** Status new container rollouts end with. */
  rollout?: 'completed' | 'failed' | 'progressing';
  /** The builder container disappears when this first returns true. */
  lost?: (moment: string) => boolean;
  /** A command that fails, by its joined words. */
  fails?: (command: string) => boolean;
}
export interface JobResult {
  builds: number;
  pushes: number;
  rollouts: number;
  /** Application images after the job, by class. */
  images: Record<string, string>;
  /** What the job deployed: registry digests, or `wrangler` for a Dockerfile Wrangler built. */
  deployed: Record<string, string>;
  checkpoint?: EngineCheckpoint;
  error?: Error;
  events: EngineEvent[];
  commands: { line: string; env: NodeJS.ProcessEnv; privateOutput?: boolean }[];
}

export class FakeAccount {
  readonly directories: string[] = [];
  /** `<repository>:<tag>` to manifest digest. */
  readonly tags = new Map<string, string>();
  readonly applications = new Map<string, Application>();
  readonly objects = new Map<string, Buffer>();
  /** Hash served by every apt suite; changing it is an upstream package release. */
  aptIndex = 'a'.repeat(64);
  registryDown = false;
  private serial = 0;

  private store(alive: (moment: string) => void): BuildCacheStore {
    return {
      get: async (key, file) => {
        alive(`cache get ${key}`);
        const value = this.objects.get(key);
        if (value) writeFileSync(file, value);
        return !!value;
      },
      put: async (key, file) => {
        alive(`cache put ${key}`);
        this.objects.set(key, readFileSync(file));
      },
    };
  }

  /** A fresh builder's checkout: the real Dockerfiles, copied files and wrangler.toml. */
  private checkout(job: Job): string {
    const root = mkdtempSync(join(tmpdir(), 'installer-images-'));
    this.directories.push(root);
    const paths = [
      ...Object.values(DOCKERFILES).map((name) => `apps/api/${name}`),
      'apps/api/wrangler.toml',
      'apps/api/scripts/codex-device-auth.mjs',
      'apps/api/scripts/claude-setup-protocol.mjs',
      'apps/api/scripts/claude-setup-token.mjs',
      'apps/api/container-entrypoints/patch-acp-amp.py',
      'apps/api/container-entrypoints/vm-agent-bootstrap.sh',
      'apps/api/container-entrypoints/compose-builder.sh',
    ];
    for (const path of paths) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      cpSync(join(repository, path), join(root, path));
    }
    mkdirSync(join(root, 'apps/api/container-artifacts'), { recursive: true });
    mkdirSync(join(root, '.wrangler'), { recursive: true });
    if (job.sandboxScript)
      writeFileSync(join(root, 'apps/api/scripts/codex-device-auth.mjs'), job.sandboxScript);
    return root;
  }

  async deploy(job: Job = {}): Promise<JobResult> {
    const root = this.checkout(job);
    const c = { ...config, ...job.config } as InstallerEngineConfig;
    // Stands in for a 40-character commit ID.
    const release = createHash('sha256')
      .update(job.vmAgent ?? 'v1')
      .digest('hex')
      .slice(0, 40);
    const names = Object.fromEntries(
      Object.keys(DOCKERFILES).map((className) => [
        className,
        `${WORKER}-${className}-${c.environment}`.toLowerCase(),
      ])
    );
    const result: JobResult = {
      builds: 0,
      pushes: 0,
      rollouts: 0,
      images: {},
      deployed: {},
      events: [],
      commands: [],
    };
    let gone = false;
    const alive = (moment: string) => {
      if (!gone && job.lost?.(moment)) gone = true;
      if (gone) throw new Error('builder container lost');
    };
    /** Docker images in this builder, by tag. */
    const local = new Map<string, string>();
    let overrides: Record<string, string> = {};
    const build = (image: string) => {
      result.builds++;
      // Floating packages and timestamps: no two builds have the same digest.
      const id = `${++this.serial}`;
      local.set(image, `sha256:${createHash('sha256').update(id).digest('hex')}`);
    };
    const push = (image: string) => {
      result.pushes++;
      this.tags.set(image, local.get(image) as string);
    };
    const wranglerDeploy = () => {
      for (const [className, name] of Object.entries(names)) {
        let image = overrides[className];
        result.deployed[className] = image?.split('@')[1] ?? 'wrangler';
        if (!image) {
          const tag = `${REGISTRY}/${name}:version-${this.serial}`;
          build(tag);
          push(tag);
          image = `${REGISTRY}/${name}@${local.get(tag)}`;
        }
        const existing = this.applications.get(name);
        if (!existing) {
          this.applications.set(name, { id: `app-${name}`, version: 1, image, rollouts: [] });
        } else if (existing.image !== image) {
          // An identical image reference is "No changes to be made": no rollout.
          result.rollouts++;
          existing.image = image;
          existing.version++;
          existing.rollouts.push({
            id: `rollout-${name}-${existing.version}`,
            status: job.rollout ?? 'completed',
            target_version: existing.version,
          });
        }
      }
    };
    const artifact = (name: string, content: string | Buffer, mode = 0o600) => {
      const path = join(root, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
      chmodSync(path, mode);
    };
    const make = (args: string[]) => {
      if (args.includes('packages/cli'))
        for (const file of [
          'sam-linux-amd64',
          'sam-linux-arm64',
          'sam-darwin-amd64',
          'sam-darwin-arm64',
          'version.json',
        ])
          artifact(`packages/cli/bin/${file}`, file, 0o700);
      else if (args.includes('build-all'))
        for (const target of ['linux-amd64', 'linux-arm64', 'darwin-amd64', 'darwin-arm64'])
          artifact(`packages/vm-agent/bin/vm-agent-${target}`, `${target} ${release}`, 0o700);
      else {
        // The builder's umask 077 compiles 0700 binaries; a cache restore writes 0755.
        const agent = `linux-amd64 ${release}`;
        const out = 'apps/api/container-artifacts';
        artifact(`${out}/vm-agent-linux-amd64`, agent, 0o700);
        artifact(`${out}/sam-builder-linux-amd64`, `builder ${release}`, 0o700);
        artifact(
          `${out}/install-opencode.sh`,
          readFileSync(join(repository, 'packages/vm-agent/internal/acp/opencode_install.sh'))
        );
        artifact(
          `${out}/vm-agent-version.json`,
          JSON.stringify({
            version: release,
            buildDate: 'unknown',
            sha256: `sha256:${createHash('sha256').update(agent).digest('hex')}`,
          })
        );
      }
    };
    const docker = (args: string[]): string => {
      if (args[0] === 'build') build(args[args.indexOf('-t') + 1]);
      if (args[0] === 'push') push(args[1]);
      if (args[0] === 'image') {
        const image = args.at(-1) as string;
        return JSON.stringify([`${image.replace(/:[^:/]+$/, '')}@${local.get(image)}`]);
      }
      if (args[0] === 'manifest') {
        const image = args.at(-1) as string;
        if (this.registryDown)
          throw new EngineCommandFailure(1, null, ['error: 503 Service Unavailable']);
        const digest = this.tags.get(image);
        if (!digest) throw new EngineCommandFailure(1, null, [`no such manifest: ${image}`]);
        return JSON.stringify({ Descriptor: { digest } });
      }
      return '';
    };
    const respond = (executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) => {
      const line = args.join(' ');
      if (executable === 'docker') return docker(args);
      if (executable === 'make') make(args);
      if (executable === 'go') return 'go version go1.26.12 linux/amd64';
      if (executable === 'git') return args.includes('HEAD') ? `${c.sourceCommit}\n` : '';
      if (executable === 'uv') return 'mistral-vibe==2.25.8\nrich==13.0.0\n';
      if (executable === 'npm') {
        const spec = args[1];
        writeFileSync(
          join(cwd, 'package-lock.json'),
          JSON.stringify({
            packages: { '': {}, [`node_modules/${spec}`]: { version: '1.0.0', integrity: spec } },
          })
        );
        return '';
      }
      if (line === 'build-local-codex') {
        artifact('apps/api/container-artifacts/codex-runtime-linux-amd64.tar.gz', 'archive');
        artifact(
          'apps/api/container-artifacts/install-codex-runtime.sh',
          readFileSync(
            join(repository, 'packages/vm-agent/internal/acp/codex_runtime_installer.sh')
          )
        );
      }
      if (line.includes('resolve-vm-agent-release.sh'))
        return `release=${release}\nbuild_date=unknown\n`;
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
      if (line.includes('registries credentials'))
        return JSON.stringify({ username: 'v1', password: REGISTRY_PASSWORD });
      // The generated config takes its images from the override variable, or the Dockerfiles.
      if (line.includes('sync-wrangler-config.ts'))
        overrides = containerImageOverrides(env.SAM_CONTAINER_IMAGE_OVERRIDES);
      if (line.includes('@simple-agent-manager/api exec wrangler deploy')) wranglerDeploy();
      return '';
    };
    const cloudflare = (url: string): Response => {
      const ok = (value: unknown) => Response.json({ success: true, result: value });
      if (url.endsWith('/containers/applications'))
        return ok([...this.applications].map(([name, { id, version }]) => ({ id, name, version })));
      const rollouts = /\/containers\/applications\/([^/]+)\/rollouts$/.exec(url);
      if (rollouts)
        return ok(
          [...this.applications.values()]
            .find((application) => application.id === rollouts[1])
            ?.rollouts.map((rollout) => ({
              ...rollout,
              steps: [
                {
                  status: rollout.status === 'completed' ? 'completed' : 'progressing',
                  step_size: { percentage: 100 },
                },
              ],
            }))
        );
      if (/\/dists\/[^/]+\/InRelease$/.test(url))
        return new Response(
          [
            'SHA256:',
            ...['main', 'restricted', 'universe', 'multiverse'].map(
              (component) => ` ${this.aptIndex} 100 ${component}/binary-amd64/Packages`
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
      if (url.endsWith('/versions/v1'))
        return ok({ annotations: { 'workers/tag': c.sourceCommit } });
      if (url.endsWith('/pages/projects/web-project'))
        return ok({
          canonical_deployment: {
            deployment_trigger: { metadata: { commit_hash: c.sourceCommit } },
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
    const runner: EngineRunner = {
      async run(command, options) {
        const line = [command.executable, ...command.args].join(' ');
        alive(line);
        result.commands.push({
          line,
          env: { ...options.env },
          privateOutput: options.privateOutput,
        });
        if (job.fails?.(line)) throw new EngineCommandFailure(1, null, [`failed: ${line}`]);
        const output = respond(command.executable, command.args, options.cwd, options.env);
        // The command finished in the account, but the builder may not live to see it.
        alive(`after ${line}`);
        return output;
      },
      async request(url) {
        alive(`request ${url}`);
        return cloudflare(url);
      },
      async sleep() {
        alive('sleep');
      },
    };
    try {
      result.checkpoint = await runInstallerEngine(c, {
        root,
        runner,
        environment: {
          PATH: '/usr/bin',
          HOME: '/root',
          CONTAINER_ROLLOUT_TIMEOUT_MS: '200',
          WRANGLER_CI_OVERRIDE_NETWORK_MODE_HOST: '1',
          ...SECRETS,
          PULUMI_CONFIG_PASSPHRASE: job.passphrase ?? SECRETS.PULUMI_CONFIG_PASSPHRASE,
          ...job.env,
        },
        checkpoint: job.checkpoint,
        save: (state) => {
          if (!gone) result.checkpoint = structuredClone(state);
        },
        emit: (event) => result.events.push(event),
        buildCache: () => this.store(alive),
      });
    } catch (error) {
      result.error = error as Error;
    }
    for (const [className, name] of Object.entries(names)) {
      const application = this.applications.get(name);
      if (application) result.images[className] = application.image;
    }
    return result;
  }
}
/** The registry repository of a class, as Wrangler names it. */
export const repositoryOf = (className: string) =>
  `${REGISTRY}/${WORKER}-${className}-staging`.toLowerCase();
