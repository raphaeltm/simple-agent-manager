import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

import * as TOML from '@iarna/toml';

import { AGENT_EMAIL_MARKER_FILE } from './configure-agent-email.js';
import {
  deployedAgentEmail,
  keepAdoptedDeployment,
  refuseForcedSetup,
  refuseRollback,
  refuseShadowedSettings,
  refuseUnopenableState,
} from './installer-engine-adoption.js';
import { CLI_OUTPUTS, openEngineBuildCache, VM_AGENT_OUTPUTS } from './installer-engine-cache.js';
import { resolveContainerImages } from './installer-engine-container-images.js';
import {
  commandLabel,
  DEFAULT_CLOUDFLARE_API_URL,
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_HEALTH_ATTEMPTS,
  DEFAULT_HEALTH_INTERVAL_MS,
  type EngineCheckpoint,
  EngineCommandFailure,
  engineFingerprint,
  type EngineOptions,
  type EngineRunner,
  type EngineTimings,
  MAX_TIMED_COMMANDS,
  processRunner,
  stackNameForEnvironment,
  validateEngineConfig,
} from './installer-engine-contract.js';
import { deployEngineApi } from './installer-engine-deploy.js';
import { fakeAiUpstreamStep } from './installer-engine-fake-ai.js';
import { applyInfrastructure, ensureInstallationKeys } from './installer-engine-keys.js';
import { vmAgentPrebuiltKey } from './installer-engine-prebuilt.js';
import { prebuiltSteps } from './installer-engine-prebuilt-steps.js';
import { verifyEngineReadiness } from './installer-engine-readiness.js';
import { readContainerArtifact, verifyPublisherRuntime } from './installer-engine-runtime.js';
import { prepareStateBackend } from './installer-engine-state.js';
import { previewExcludeArgs } from './retire-key-resources.js';
export * from './installer-engine-contract.js';
/** The checkpoint to resume from, or a new one; a checkpoint for other inputs is refused. */
function startingCheckpoint(
  checkpoint: EngineCheckpoint | undefined,
  fingerprint: string
): EngineCheckpoint {
  const state = checkpoint ?? {
    schemaVersion: 1,
    fingerprint,
    completed: [],
    status: 'running',
  };
  if (
    state.schemaVersion !== 1 ||
    state.fingerprint !== fingerprint ||
    !Array.isArray(state.completed)
  ) {
    throw new Error('Checkpoint does not match approved installation inputs');
  }
  return state;
}
export async function runInstallerEngine(
  input: unknown,
  options: EngineOptions
): Promise<EngineCheckpoint> {
  const c = validateEngineConfig(input);
  const state = startingCheckpoint(options.checkpoint, engineFingerprint(c));
  const baseRunner = options.runner ?? processRunner;
  const timings = (state.timings ??= { phases: {}, commands: [] });
  const recordCommand = (command: EngineTimings['commands'][number]) => {
    timings.commands.push(command);
    if (timings.commands.length > MAX_TIMED_COMMANDS)
      timings.commands.splice(0, timings.commands.length - MAX_TIMED_COMMANDS);
  };
  const runner: EngineRunner = {
    ...baseRunner,
    async run(command, runOptions) {
      const started = Date.now();
      try {
        return await baseRunner.run(command, runOptions);
      } finally {
        recordCommand({
          phase: state.activePhase ?? '',
          label: commandLabel(command),
          ms: Date.now() - started,
        });
      }
    },
  };
  const root = resolve(options.root);
  const stack = stackNameForEnvironment(c.environment);
  const prefix = c.prefix;
  if (!prefix) throw new Error('Resolved installation prefix missing');
  const bucket = `${prefix}-${stack}-assets`;
  const stateBucket =
    c.stateBucket ?? c.adoption?.stateBucket ?? `${prefix}-pulumi-state-${c.environment}`;
  const env: NodeJS.ProcessEnv = {
    ...options.environment,
    BASE_DOMAIN: c.baseDomain,
    RESOURCE_PREFIX: prefix,
    PULUMI_STACK: stack,
    CF_ACCOUNT_ID: c.accountId,
    CF_ZONE_ID: c.zoneId,
    CLOUDFLARE_ACCOUNT_ID: c.accountId,
    CLOUDFLARE_API_TOKEN: options.environment.CF_API_TOKEN,
    AWS_ACCESS_KEY_ID: options.environment.R2_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY: options.environment.R2_SECRET_ACCESS_KEY,
    PULUMI_STATE_BUCKET: stateBucket,
    AWS_REQUEST_CHECKSUM_CALCULATION:
      options.environment.AWS_REQUEST_CHECKSUM_CALCULATION || 'when_supported',
    R2_BUCKET: bucket,
    R2_BUCKET_NAME: bucket,
    AI_GATEWAY_ID: prefix,
    GITHUB_WORKSPACE: root,
    RUNNER_TEMP: join(root, '.wrangler', 'installer-engine'),
    VITE_API_URL: `https://api.${c.baseDomain}`,
  };
  for (const name of [
    'CF_API_TOKEN',
    'R2_ACCESS_KEY_ID',
    'R2_SECRET_ACCESS_KEY',
    'PULUMI_CONFIG_PASSPHRASE',
  ]) {
    if (!options.environment[name])
      throw new Error(`Required private environment variable ${name} is missing`);
  }
  if (c.profile !== 'legacy-ci' && !options.environment.CF_RUNTIME_API_TOKEN)
    throw new Error('Required private environment variable CF_RUNTIME_API_TOKEN is missing');
  mkdirSync(join(root, '.wrangler', 'installer-engine'), { recursive: true, mode: 0o700 });
  let operation = 'phase-validation';
  let goVersion = '';
  const execute = (
    executable: string,
    args: string[],
    cwd = root,
    discardOutput = false,
    privateOutput = false
  ) => {
    operation =
      executable === 'pulumi'
        ? `pulumi.${args[0]}`
        : executable === 'bash'
          ? `script.${args[0]?.split('/').pop()}`
          : executable;
    return runner.run(
      { executable, args },
      {
        cwd,
        env,
        timeoutMs: c.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
        discardOutput,
        privateOutput,
      }
    );
  };
  const pnpm = (...args: string[]) => execute('pnpm', args);
  /** For commands whose output is only progress (see EngineRunOptions.discardOutput). */
  const pnpmProgress = (...args: string[]) => execute('pnpm', args, root, true);
  const script = (name: string, ...args: string[]) =>
    execute('bash', [`scripts/deploy/${name}`, ...args]);
  const pulumi = (...args: string[]) => execute('pulumi', args, join(root, 'infra'));
  /**
   * `pulumi preview --json` prints resource state, and a RandomId's `id` in that state is a raw
   * key. No environment variable holds it, so a failed preview must report no output at all.
   */
  const previewJson = (...flags: string[]) =>
    execute('pulumi', ['preview', ...flags, '--json'], join(root, 'infra'), false, true);
  /** URNs only: never `pulumi stack export`, whose RandomId ids are raw keys. */
  const stackUrns = async () =>
    (
      await execute(
        'bash',
        [join(root, 'scripts/deploy/pulumi-stack-urns.sh')],
        join(root, 'infra')
      )
    )
      .split('\n')
      .filter(Boolean);
  const wrangler = (app: string, ...args: string[]) =>
    pnpm('--filter', `@simple-agent-manager/${app}`, 'exec', 'wrangler', ...args);
  const request = (url: string, init?: RequestInit) =>
    runner.request(url, {
      ...init,
      signal: AbortSignal.timeout(c.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS),
    });
  const sync = () => pnpm('exec', 'tsx', 'scripts/deploy/sync-wrangler-config.ts');
  const deployApi = () => {
    operation = 'worker.deploy';
    return deployEngineApi(c, runner, root, env);
  };
  // Installations always prepare Email Sending: email sign-in codes and agent email need it.
  // The script skips itself when the token lacks the email permissions (installs created before
  // the installer requested them), and any other failure leaves email off instead of failing
  // the install: sign-in then falls back to an OAuth provider during first-run setup.
  const prepareInstallationEmail = async () => {
    env.AGENT_EMAIL_ENABLED = 'true';
    try {
      await pnpm('exec', 'tsx', 'scripts/deploy/configure-agent-email.ts');
    } catch (error) {
      if (!(error instanceof EngineCommandFailure)) throw error;
      // A retry can reuse a checkout whose earlier run prepared email. Leaving that marker would
      // make sync deploy the AGENT_EMAIL binding, so setup would offer email-only sign-in for a
      // domain this run could not prepare.
      rmSync(join(root, '.wrangler', AGENT_EMAIL_MARKER_FILE), { force: true });
      // Logged as its own optional step so the install log shows why email is off.
      // prepareInstallationEmail never runs for legacy-ci, so the tail goes to the owner only.
      options.emit({
        phase: 'agent-email',
        status: 'failed',
        operation: 'configure-agent-email',
        exitCode: error.exitCode,
        signal: error.signal,
        tail: error.tail,
      });
    }
  };
  const phase = async (name: string, action: () => Promise<unknown>) => {
    state.status = 'running';
    state.activePhase = name;
    await options.save(state);
    operation = 'phase-validation';
    options.emit({ phase: name, status: 'started' });
    const started = Date.now();
    try {
      await action();
      timings.phases[name] = Date.now() - started;
      if (!state.completed.includes(name)) state.completed.push(name);
      delete state.activePhase;
      await options.save(state);
      options.emit({ phase: name, status: 'completed' });
    } catch (error) {
      timings.phases[name] = Date.now() - started;
      state.status = 'failed';
      await options.save(state);
      options.emit({
        phase: name,
        status: 'failed',
        operation,
        ...(error instanceof EngineCommandFailure
          ? {
              exitCode: error.exitCode,
              signal: error.signal,
              // Installations report to the owner's own account; CI logs are public.
              ...(c.profile === 'legacy-ci' ? {} : { tail: error.tail }),
            }
          : {}),
      });
      throw new Error(`Installation phase ${name} failed; private tool output was withheld`);
    }
  };
  await phase('preflight', async () => {
    if ((await execute('git', ['rev-parse', 'HEAD'])).trim() !== c.sourceCommit)
      throw new Error('Source mismatch');
    if (!c.dryRun) {
      goVersion = (await execute('go', ['version'])).trim();
      if (!goVersion.startsWith('go version go1.26.12 '))
        throw new Error('Unsupported Go toolchain');
      await execute('docker', ['info']);
    }
    await execute('pulumi', ['version']);
    // The release is a content hash of the agent's build inputs and its build date is
    // the literal `unknown` (resolve-vm-agent-release.sh), so a shallow clone is enough.
    const resolved = await script('resolve-vm-agent-release.sh', c.sourceCommit);
    const release = /^release=([0-9a-f]{40})$/m.exec(resolved)?.[1];
    const date = /^build_date=(unknown)$/m.exec(resolved)?.[1];
    if (!release || !date) throw new Error('Invalid agent identity');
    Object.assign(env, {
      VM_AGENT_RELEASE: release,
      VM_AGENT_BUILD_DATE: date,
      VM_AGENT_REQUIRED_VERSION: c.skipAgent ? '' : release,
    });
    await pnpm('install', '--frozen-lockfile');
  });
  // Phase keys are durable checkpoint and progress vocabulary. The installation key
  // predates staging the pinned publisher archive instead of compiling Codex.
  if (!c.dryRun)
    await phase(
      c.profile === 'legacy-ci' ? 'codex-publisher-artifact' : 'codex-source-build',
      async () => {
        await execute(c.codexBuild.executable, c.codexBuild.args);
        for (const file of ['codex-runtime-linux-amd64.tar.gz', 'install-codex-runtime.sh']) {
          if (!existsSync(join(root, 'apps/api/container-artifacts', file)))
            throw new Error('Codex runtime missing');
        }
        if (c.profile !== 'legacy-ci') verifyPublisherRuntime(root);
      }
    );
  const configureWorkersDev = async () => {
    if (c.dryRun) return;
    const subdomainUrl = `${c.cloudflareApiUrl ?? DEFAULT_CLOUDFLARE_API_URL}/accounts/${c.accountId}/workers/subdomain`;
    const response = await request(subdomainUrl, {
      headers: { Authorization: `Bearer ${env.CF_API_TOKEN}` },
    });
    if (!response.ok && response.status !== 404) throw new Error('workers.dev inspection failed');
    const body = response.ok
      ? ((await response.json()) as { result?: { subdomain?: string } })
      : {};
    if (c.profile !== 'legacy-ci' && body.result?.subdomain !== c.workersDev.subdomain)
      throw new Error(
        'Account workers.dev target changed or disappeared; review installation approval'
      );
    const workersDevSubdomain = body.result?.subdomain ?? prefix;
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(workersDevSubdomain))
      throw new Error('Invalid workers.dev subdomain');
    if (!body.result?.subdomain) {
      const created = await request(subdomainUrl, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${env.CF_API_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ subdomain: prefix }),
      });
      if (!created.ok) throw new Error('workers.dev initialization failed');
    }
    await pulumi('config', 'set', 'workersDevSubdomain', workersDevSubdomain);
  };
  await phase('state-backend', () =>
    prepareStateBackend({
      config: c,
      apiBase: c.cloudflareApiUrl ?? DEFAULT_CLOUDFLARE_API_URL,
      stateBucket,
      stack,
      prefix,
      token: String(env.CF_API_TOKEN),
      adopt: !!c.adoption,
      request,
      createBucket: () => wrangler('api', 'r2', 'bucket', 'create', stateBucket),
      prepareLegacyCiBackend: () => pnpm('exec', 'tsx', 'scripts/deploy/installer-engine-ci-s3.ts'),
      login: (url) => execute('pulumi', ['login', url]),
      pulumi,
      configureWorkersDev,
    })
  );
  if (c.dryRun) {
    // No --diff: a diff that deletes or replaces a random.RandomId prints its id, the raw key.
    // Key resources still in state are excluded: their planned deletion would refuse the
    // preview, and its oldState would carry a RandomId's raw id.
    await phase('infrastructure-preview', async () =>
      pulumi('preview', ...previewExcludeArgs(await stackUrns()))
    );
    state.status = 'completed';
    delete state.activePhase;
    await options.save(state);
    return state;
  }
  const cloudflareAccess = {
    request,
    apiBase: c.cloudflareApiUrl ?? DEFAULT_CLOUDFLARE_API_URL,
    accountId: c.accountId,
    token: String(env.CF_API_TOKEN),
  };
  if (c.adoption?.takeover)
    await phase('adoption-preflight', async () => {
      await refuseUnopenableState(() =>
        execute('pulumi', ['stack'], join(root, 'infra'), true, true)
      );
      await refuseForcedSetup({ ...cloudflareAccess, worker: `${prefix}-api-${stack}` });
      await refuseShadowedSettings({ ...cloudflareAccess, worker: `${prefix}-api-${stack}` });
      await refuseRollback({
        ...cloudflareAccess,
        root,
        stackOutputs: () => pulumi('stack', 'output', '--json'),
        allowNewerDatabase: c.stagingMode === true,
      });
    });
  // Installation outputs outlive the container through the state bucket, which exists
  // from here on and persists across installations of this account and domain.
  // Not on a takeover: the cache lives in the state bucket, and a takeover that is refused must
  // leave that bucket exactly as it found it. The first update after it fills the cache.
  const cached = await openEngineBuildCache({
    options,
    enabled: c.profile !== 'legacy-ci' && !c.adoption?.takeover,
    accountId: c.accountId,
    bucket: stateBucket,
    root,
    sourceCommit: c.sourceCommit,
    passphrase: options.environment.PULUMI_CONFIG_PASSPHRASE,
    git: (args) => execute('git', args),
  });
  // The Go builds need no infrastructure, so they start now and overlap the Pulumi
  // and Cloudflare configuration phases; the phases that use their outputs await
  // them. A failure surfaces where it is awaited. Both are cache-or-build steps.
  const background = (work: () => Promise<void>) => {
    const running = work();
    running.catch(() => undefined);
    return running;
  };
  // Prebuilt artifacts are an optional fast path for installations; legacy CI builds.
  const prebuilt = prebuiltSteps({ config: c, runner, root, env, prefix, stack });
  const vmAgentBuild = background(() =>
    // Keyed by the content-derived VM-agent release, so later commits that leave
    // packages/vm-agent untouched reuse the same verified binaries.
    cached(
      'vm-agent',
      {
        release: String(env.VM_AGENT_RELEASE),
        buildDate: String(env.VM_AGENT_BUILD_DATE),
        go: goVersion,
      },
      VM_AGENT_OUTPUTS,
      'packages/vm-agent',
      async () => {
        const prebuiltKey = vmAgentPrebuiltKey(
          String(env.VM_AGENT_RELEASE),
          String(env.VM_AGENT_BUILD_DATE),
          goVersion
        );
        if (!c.skipAgent && (await prebuilt.files('vm-agent', prebuiltKey, VM_AGENT_OUTPUTS)))
          return;
        const version = [
          `VERSION=${env.VM_AGENT_RELEASE}`,
          `BUILD_DATE=${env.VM_AGENT_BUILD_DATE}`,
        ];
        // The targets publish-vm-agent-artifacts.sh uploads. prepare-container
        // reuses the linux/amd64 one instead of compiling it a second time.
        if (!c.skipAgent)
          await execute('make', [
            '-C',
            'packages/vm-agent',
            'build-linux-amd64',
            'build-linux-arm64',
            'build-darwin-arm64',
            ...version,
          ]);
        await execute('make', [
          '-C',
          'packages/vm-agent',
          '-o',
          'prepare-codex-runtime',
          ...(c.skipAgent ? [] : ['-o', 'build-linux-amd64']),
          'prepare-container',
          ...version,
        ]);
      }
    )
  );
  // Container images are keyed by their build inputs, which include the VM-agent
  // outputs, so the import waits for them. It returns only the images that match.
  const imageImport = prebuilt.images(vmAgentBuild);
  const cliBuild = background(async () => {
    // The CLI imports nothing outside packages/cli, and its build embeds no commit
    // (packages/cli/Makefile), so the directory's tree and the toolchain decide its bytes.
    const tree = (await execute('git', ['rev-parse', 'HEAD:packages/cli'])).trim();
    await cached('cli', { tree, go: goVersion }, CLI_OUTPUTS, 'packages/cli', () =>
      execute('make', ['-C', 'packages/cli', 'build-all'])
    );
    await execute('make', ['-C', 'packages/cli', 'version']);
  });
  const apiWorker = `${prefix}-api-${stack}`;
  await phase('infrastructure', () =>
    applyInfrastructure({
      takeover: !!c.adoption?.takeover,
      listUrns: stackUrns,
      previewJson,
      refresh: () =>
        execute('bash', [join(root, 'scripts/deploy/pulumi-refresh-safe.sh')], join(root, 'infra')),
      pulumiQuiet: (args) => execute('pulumi', args, join(root, 'infra'), true),
      up: () => pulumi('up', '--yes', '--skip-preview'),
      worker: { ...cloudflareAccess, worker: apiWorker },
    })
  );
  let outputs: Record<string, unknown> = {};
  await phase('resolve-infrastructure', async () => {
    const parsed: unknown = JSON.parse(await pulumi('stack', 'output', '--json'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error('Invalid infrastructure outputs');
    outputs = parsed as Record<string, unknown>;
  });
  const output = (name: string) => {
    const value = outputs[name];
    if (typeof value !== 'string' || !value)
      throw new Error('Required infrastructure output missing');
    return value;
  };
  if (output('r2Name') !== bucket || output('cloudflareAccountId') !== c.accountId)
    throw new Error('Infrastructure identity mismatch');
  await phase('configure-services', async () => {
    if (c.adoption)
      await keepAdoptedDeployment(env, {
        ...cloudflareAccess,
        worker: apiWorker,
        root,
      });
    Object.assign(env, {
      D1_DATABASE_IDS: `${output('d1DatabaseId')} ${output('observabilityD1DatabaseId')}`,
      PAGES_PROJECT: output('pagesName'),
      PAGES_DOMAIN: `app.${c.baseDomain}`,
    });
    if (c.profile === 'legacy-ci')
      await pnpm('exec', 'tsx', 'scripts/deploy/configure-agent-email.ts');
    else if (!c.adoption) await prepareInstallationEmail();
    else if (await deployedAgentEmail({ ...cloudflareAccess, worker: `${prefix}-api-${stack}` })) {
      // An adopted deployment keeps the email it has, and this step creates nothing for it.
      env.AGENT_EMAIL_EXISTING_ONLY = 'true';
      await prepareInstallationEmail();
    } else rmSync(join(root, '.wrangler', AGENT_EMAIL_MARKER_FILE), { force: true });
    await sync();
    await script('configure-r2-cors.sh');
    await script('configure-ai-gateway.sh');
    // An adopted deployment keeps the read-replication mode it runs with. Its owner may have set
    // D1_READ_REPLICATION_MODE=disabled in the fork's GitHub Environment, which this job cannot
    // see, and the script's default (auto) would change both databases.
    if (!c.adoption) await script('configure-d1-read-replication.sh');
    await script('verify-pages-domain.sh');
  });
  await phase('build', async () => {
    // Only what this deploy publishes: the web app, and the packages the API and Tail Workers
    // import. Wrangler bundles the Workers from source, and service-artifact.mjs bundles the
    // installation service from source, so neither needs its own build here.
    await pnpm(
      'exec',
      'turbo',
      'run',
      'build',
      '--filter=@simple-agent-manager/web...',
      '--filter=@simple-agent-manager/api^...',
      '--filter=@simple-agent-manager/tail-worker^...'
    );
    await vmAgentBuild;
    if (options.reportArtifact)
      await options.reportArtifact(
        readContainerArtifact(root, String(env.VM_AGENT_RELEASE), String(env.VM_AGENT_BUILD_DATE))
      );
  });
  await phase('migrations', async () => {
    await pnpmProgress(
      'exec',
      'tsx',
      'scripts/deploy/d1-migration-safety.ts',
      '--env',
      c.environment,
      `--database=DATABASE:${output('d1DatabaseName')}`,
      `--database=OBSERVABILITY_DATABASE:${output('observabilityD1DatabaseName')}`
    );
    await pnpmProgress(
      'exec',
      'tsx',
      'scripts/deploy/project-data-archive-routing-guard.ts',
      `--env=${c.environment}`,
      `--database=DATABASE:${output('d1DatabaseName')}`
    );
  });
  await phase('publish-agent-artifacts', async () => {
    if (!c.skipAgent) await script('publish-vm-agent-artifacts.sh');
    await execute(c.codexPublish.executable, c.codexPublish.args);
  });
  if (c.profile === 'legacy-ci')
    await phase('docker-host', async () => {
      await execute('sudo', [
        'node',
        'scripts/deploy/configure-docker-mirror.mjs',
        '/etc/docker/daemon.json',
        env.DOCKER_HUB_MIRROR_URL || 'https://mirror.gcr.io',
      ]);
      await execute('sudo', ['systemctl', 'restart', 'docker']);
    });
  // Installation keys go straight into the API Worker and are never read back. Installer runs may
  // create the ones it lacks (ENCRYPTION_KEY only for a brand-new installation); CI deploys and
  // adoptions of an existing ENCRYPTION_KEY only require them.
  const installationKeys = () =>
    ensureInstallationKeys({
      mayCreate: c.profile !== 'legacy-ci',
      freshInstallation: !c.adoption,
      worker: { ...cloudflareAccess, worker: apiWorker },
      databaseId: output('d1DatabaseId'),
    });
  await phase('bootstrap-api-tail', async () => {
    // Published images where they match, this account's own for the rest. CI runs container-image-reuse.ts as its own step.
    const imported = await imageImport;
    const images =
      c.profile === 'legacy-ci'
        ? imported
        : await resolveContainerImages({
            config: c,
            runner,
            root,
            env,
            worker: apiWorker,
            imported,
            record: recordCommand,
            emit: options.emit,
          });
    if (Object.keys(images).length) {
      env.SAM_CONTAINER_IMAGE_OVERRIDES = JSON.stringify(images);
      await sync();
    }
    const firstDeploy = existsSync(join(root, '.wrangler/api-worker-first-deploy'));
    if (firstDeploy) {
      await deployApi();
      // The Worker exists from here on: give it its keys at once rather than after the Tail
      // Worker, so it serves as little as possible without them.
      await installationKeys();
    }
    await wrangler('tail-worker', 'deploy', '--env', c.environment);
    if (existsSync(join(root, '.wrangler/tail-worker-first-deploy'))) await sync();
    if (firstDeploy) await deployApi();
  });
  await phase('installation-keys', installationKeys);
  await phase('publish-application', async () => {
    await wrangler(
      'web',
      'pages',
      'deploy',
      'dist',
      '--project-name',
      output('pagesName'),
      '--branch',
      'main',
      '--commit-hash',
      c.sourceCommit
    );
    operation = 'script.configure-secrets.sh';
    await runner.run(
      { executable: 'bash', args: ['scripts/deploy/configure-secrets.sh', c.environment] },
      {
        cwd: root,
        timeoutMs: c.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
        env: {
          ...env,
          CF_API_TOKEN:
            c.profile === 'legacy-ci'
              ? options.environment.CF_API_TOKEN
              : options.environment.CF_RUNTIME_API_TOKEN,
          // An adopted deployment already has its administrators; an owner binding would lock
          // out every user but one (bootstrap-owner.ts). Empty leaves any existing value alone.
          BOOTSTRAP_OWNER_EMAIL: c.adoption ? '' : c.ownerEmail,
          // Both adopted and fresh staging installations keep the trust their owner set.
          // Preserving an absent secret never enables sign-in; ordinary fresh installs stay off.
          ...(c.adoption || c.stagingMode ? { AGENT_SIGN_IN_TRUST_KEEP_WHEN_UNSET: 'true' } : {}),
        },
      }
    );
    await deployApi();
  });
  // Staging stacks only: the test-only fake AI upstream the API Worker's vars already name.
  const fakeAi = fakeAiUpstreamStep(stack, prefix);
  if (fakeAi)
    await phase('fake-ai-upstream', async () => {
      Object.assign(env, fakeAi.env);
      await pnpm(...fakeAi.args);
    });
  await phase('publish-cli', async () => {
    await cliBuild;
    for (const file of [
      'sam-linux-amd64',
      'sam-linux-arm64',
      'sam-darwin-amd64',
      'sam-darwin-arm64',
      'version.json',
    ]) {
      await wrangler(
        'api',
        'r2',
        'object',
        'put',
        `${bucket}/cli/${file}`,
        '--file',
        join(root, 'packages/cli/bin', file),
        '--remote'
      );
    }
  });
  await phase('health', async () => {
    operation = 'deployment-readiness';
    for (let attempt = 0; attempt < (c.healthAttempts ?? DEFAULT_HEALTH_ATTEMPTS); attempt++) {
      try {
        await verifyEngineReadiness({
          request,
          apiBase: c.cloudflareApiUrl ?? DEFAULT_CLOUDFLARE_API_URL,
          accountId: c.accountId,
          token: String(env.CF_API_TOKEN),
          worker: apiWorker,
          pages: output('pagesName'),
          domain: c.baseDomain,
          commit: c.sourceCommit,
        });
        return;
      } catch {
        /* bounded retries; never expose response data */
      }
      await runner.sleep(c.healthIntervalMs ?? DEFAULT_HEALTH_INTERVAL_MS);
    }
    throw new Error('Health verification failed');
  });
  // An adopted deployment has an owner and closed setup: there is no setup token to hand over.
  if (options.saveResult && c.profile !== 'legacy-ci' && !c.adoption)
    await phase('owner-handoff', async () => {
      const generated = TOML.parse(
        readFileSync(join(root, 'apps/api/wrangler.toml'), 'utf8')
      ) as unknown as { env?: Record<string, { vars?: { SETUP_TOKEN?: unknown } }> };
      const setupToken = generated.env?.[c.environment]?.vars?.SETUP_TOKEN;
      if (typeof setupToken !== 'string' || !setupToken)
        throw new Error('Final setup token unavailable');
      await options.saveResult?.({
        sourceCommit: c.sourceCommit,
        appUrl: `https://app.${c.baseDomain}`,
        setupToken,
      });
    });
  state.status = 'completed';
  delete state.activePhase;
  await options.save(state);
  return state;
}
