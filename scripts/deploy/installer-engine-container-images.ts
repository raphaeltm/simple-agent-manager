import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  EngineCommandFailure,
  type EngineOptions,
  type EngineRunner,
  type EngineTimings,
  type InstallerEngineConfig,
} from './installer-engine-contract.js';

const OUTCOMES = ['reused', 'appended', 'built', 'rebuild-by-wrangler'];

interface ReportedDecision {
  className: string;
  outcome: string;
  reference: string | null;
  seconds: number;
}

function isDecision(value: unknown): value is ReportedDecision {
  if (!value || typeof value !== 'object') return false;
  const d = value as Record<string, unknown>;
  return (
    typeof d.className === 'string' &&
    /^[A-Za-z]{1,64}$/.test(d.className) &&
    typeof d.outcome === 'string' &&
    OUTCOMES.includes(d.outcome) &&
    (d.reference === null || typeof d.reference === 'string') &&
    typeof d.seconds === 'number'
  );
}

interface ImageStep {
  config: InstallerEngineConfig;
  runner: EngineRunner;
  root: string;
  env: NodeJS.ProcessEnv;
  worker: string;
  record(command: EngineTimings['commands'][number]): void;
  emit: EngineOptions['emit'];
}

/**
 * Reuse, append to or build the container images (container-image-reuse.ts) for an installation.
 * Returns a digest-pinned reference per class; Wrangler builds the classes left out.
 *
 * A failed step returns none and is reported as its own optional step, because the deploy goes
 * on: Wrangler builds the Dockerfiles, and a build that really is broken fails there.
 */
export async function resolveContainerImages(input: ImageStep): Promise<Record<string, string>> {
  try {
    return await runImageStep(input);
  } catch (error) {
    input.emit({
      phase: 'container-images',
      status: 'failed',
      operation: 'container-image-reuse',
      ...(error instanceof EngineCommandFailure
        ? { exitCode: error.exitCode, signal: error.signal, tail: error.tail }
        : {}),
    });
    return {};
  }
}

async function runImageStep(input: ImageStep): Promise<Record<string, string>> {
  const { config, runner, root } = input;
  const work = join(root, '.wrangler', 'installer-engine');
  const decisionsFile = join(work, 'container-images.json');
  const uv = join(work, 'uv');
  // A retry can reuse the checkout: never read an earlier run's decisions.
  rmSync(decisionsFile, { force: true });
  const run = (executable: string, args: string[], env: NodeJS.ProcessEnv) =>
    runner.run(
      { executable, args },
      {
        cwd: root,
        env,
        timeoutMs: config.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
        discardOutput: true,
      }
    );
  await run('bash', ['scripts/deploy/install-uv.sh', uv], input.env);
  await run('pnpm', ['exec', 'tsx', 'scripts/deploy/container-image-reuse.ts'], {
    ...input.env,
    API_WORKER_NAME: input.worker,
    DEPLOY_ENV: config.environment,
    UV_BIN: join(uv, 'uv'),
    CONTAINER_IMAGE_DECISIONS_FILE: decisionsFile,
  });
  const decisions: unknown = JSON.parse(readFileSync(decisionsFile, 'utf8'));
  if (!Array.isArray(decisions) || !decisions.every(isDecision))
    throw new Error('Invalid container image decisions');
  // Stored with the job, so an image that is rebuilt on every deploy without a reason shows up.
  for (const { className, outcome, seconds } of decisions)
    input.record({
      phase: 'bootstrap-api-tail',
      label: `container-image ${className.toLowerCase()} ${outcome}`,
      ms: Math.max(0, Math.round(seconds * 1000)),
    });
  return Object.fromEntries(
    decisions.flatMap((d) => (d.reference === null ? [] : [[d.className, d.reference]]))
  );
}
