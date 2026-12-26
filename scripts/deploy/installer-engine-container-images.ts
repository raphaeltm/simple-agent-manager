import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import * as TOML from '@iarna/toml';

import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  EngineCommandFailure,
  type EngineOptions,
  type EngineRunner,
  type EngineTimings,
  type InstallerEngineConfig,
} from './installer-engine-contract.js';

const OUTCOMES = new Set(['reused', 'appended', 'built', 'rebuild-by-wrangler']);
/** Same shape as the label rule of the service that stores timings (builder-validate.ts). */
const CAUSE = /^[a-z][a-z-]{0,40}$/;

interface ReportedDecision {
  className: string;
  outcome: string;
  cause: string;
  reference: string | null;
  seconds: number;
  /** Set when staging mode's exception was used: minutes since the image's full build started. */
  ageMinutes?: number;
}

function isDecision(value: unknown): value is ReportedDecision {
  if (!value || typeof value !== 'object') return false;
  const d = value as Record<string, unknown>;
  return (
    typeof d.className === 'string' &&
    /^[A-Za-z]{1,64}$/.test(d.className) &&
    typeof d.outcome === 'string' &&
    OUTCOMES.has(d.outcome) &&
    typeof d.cause === 'string' &&
    CAUSE.test(d.cause) &&
    (d.reference === null || typeof d.reference === 'string') &&
    typeof d.seconds === 'number' &&
    (d.ageMinutes === undefined ||
      (Number.isSafeInteger(d.ageMinutes) && Number(d.ageMinutes) >= 0))
  );
}

interface ImageStep {
  config: InstallerEngineConfig;
  runner: EngineRunner;
  root: string;
  env: NodeJS.ProcessEnv;
  worker: string;
  /** References of published images already copied into the account, by class. */
  imported: Record<string, string>;
  record(command: EngineTimings['commands'][number]): void;
  emit: EngineOptions['emit'];
}

/**
 * Reuse, append to or build the container images (container-image-reuse.ts) of the classes that
 * have no published image. Returns a digest-pinned reference per class, the imported ones
 * included; Wrangler builds the classes left out.
 *
 * A failed step adds none and is reported as its own optional step, because the deploy goes on:
 * Wrangler builds the Dockerfiles, and a build that really is broken fails there. The step may
 * have pinned images in the Wrangler configuration before it failed, so that is put back first.
 */
export async function resolveContainerImages(input: ImageStep): Promise<Record<string, string>> {
  const wranglerToml = join(input.root, 'apps/api/wrangler.toml');
  const before = readFileSync(wranglerToml, 'utf8');
  try {
    return { ...input.imported, ...(await runImageStep(input)) };
  } catch (error) {
    input.emit({
      phase: 'container-images',
      status: 'failed',
      operation: 'container-image-reuse',
      ...(error instanceof EngineCommandFailure
        ? { exitCode: error.exitCode, signal: error.signal, tail: error.tail }
        : {}),
    });
    writeFileSync(wranglerToml, before, 'utf8');
    return input.imported;
  }
}

async function runImageStep(input: ImageStep): Promise<Record<string, string>> {
  const { config, runner, root } = input;
  const { containers = [] } = TOML.parse(
    readFileSync(join(root, 'apps/api/wrangler.toml'), 'utf8')
  ) as { containers?: { class_name: string }[] };
  if (containers.every(({ class_name }) => Object.hasOwn(input.imported, class_name))) return {};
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
    // The only place that turns on staging mode's exception (container-image-staging.ts).
    CONTAINER_IMAGE_STAGING_MODE: config.stagingMode === true ? 'true' : undefined,
    ...(Object.keys(input.imported).length
      ? { SAM_CONTAINER_IMAGE_OVERRIDES: JSON.stringify(input.imported) }
      : {}),
  });
  const decisions: unknown = JSON.parse(readFileSync(decisionsFile, 'utf8'));
  if (!Array.isArray(decisions) || !decisions.every(isDecision))
    throw new Error('Invalid container image decisions');
  // Stored with the job, so an image that every deploy rebuilds shows up together with its cause.
  for (const { className, outcome, cause, seconds, ageMinutes } of decisions)
    input.record({
      phase: 'bootstrap-api-tail',
      label: `container-image ${className.toLowerCase()} ${outcome} ${cause}${
        ageMinutes === undefined ? '' : ` ${ageMinutes}-minutes-old`
      }`,
      ms: Math.max(0, Math.round(seconds * 1000)),
    });
  return Object.fromEntries(
    decisions.flatMap((d) => (d.reference === null ? [] : [[d.className, d.reference]]))
  );
}
