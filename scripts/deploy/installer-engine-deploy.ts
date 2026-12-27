import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  createRolloutApi,
  readRolloutTiming,
  snapshotApplications,
  waitForContainerRollouts,
} from './container-rollout.js';
import {
  assertWorkerDeployDiagnostics,
  DEFAULT_COMMAND_TIMEOUT_MS,
  type EngineRunner,
  type InstallerEngineConfig,
} from './installer-engine-contract.js';
import { containerApplicationNames } from './wait-container-rollout.js';

export async function deployEngineApi(
  config: InstallerEngineConfig,
  runner: EngineRunner,
  root: string,
  env: NodeJS.ProcessEnv
): Promise<void> {
  const worker = `${env.RESOURCE_PREFIX}-api-${env.PULUMI_STACK}`;
  if (!env.RESOURCE_PREFIX || !env.PULUMI_STACK || !env.CLOUDFLARE_API_TOKEN)
    throw new Error('Container rollout gate requires resolved deployment identity');
  const timing = readRolloutTiming(env);
  const token = env.CLOUDFLARE_API_TOKEN;
  const api = () =>
    createRolloutApi(
      config.accountId,
      token,
      AbortSignal.timeout(timing.timeoutMs),
      (url, init) => runner.request(String(url), init),
      config.cloudflareApiUrl
    );
  const names = containerApplicationNames(
    readFileSync(join(root, 'apps/api/wrangler.toml'), 'utf8'),
    worker,
    config.environment
  );
  // Snapshot before every publication, including bootstrap revisions and retries.
  const before = await snapshotApplications(api(), names, {
    ...timing,
    sleep: (ms) => runner.sleep(ms),
  });
  const diagnostics = await runner.run(
    {
      executable: 'pnpm',
      args: [
        '--filter',
        '@simple-agent-manager/api',
        'exec',
        'wrangler',
        'deploy',
        '--env',
        config.environment,
        '--tag',
        config.sourceCommit,
        '--message',
        `commit:${config.sourceCommit}`,
        // One step instead of two halves the wait for new containers. Only a service in staging
        // mode sets this: elsewhere the first, smaller step limits the harm of a broken image.
        ...(config.stagingMode === true ? ['--containers-rollout', 'immediate'] : []),
      ],
    },
    {
      cwd: root,
      env,
      timeoutMs: config.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
      includeStderr: true,
    }
  );
  assertWorkerDeployDiagnostics(diagnostics, env.ARTIFACTS_BINDING_ENABLED === 'true');
  await waitForContainerRollouts(api(), before, { ...timing, sleep: (ms) => runner.sleep(ms) });
}
