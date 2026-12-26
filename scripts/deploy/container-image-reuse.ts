/**
 * Deploy step: give each Instant container image a content key and reuse the
 * image already in the account registry when the key is unchanged.
 *
 * Wrangler builds Dockerfiles itself and, on a fresh runner, always pushes a new
 * digest, which starts a container rollout (2026-11: ~6 min build and push plus
 * ~6 min rollout per deploy). Here every image input is keyed
 * (`container-image-inputs.ts`), and a deploy that pushes an image records its digest
 * under that key (`container-image-records.ts`; a registry tag would not show who pushed it):
 *
 * - recorded for these inputs: deploy that digest. Same digest as the running application
 *   means Wrangler applies no change and starts no rollout.
 * - not recorded, but a full build is whose other inputs are the same and only the binaries
 *   compiled from this repository differ (record `layers-<key without them>`): put the new
 *   binaries in one layer on top of it. Any other changed input, an apt or npm release
 *   included, changes that key too, so an append never carries an old package forward.
 * - neither: build with Wrangler's flags, push, record under both names, deploy the digest.
 *   The rollout gate (`wait-container-rollout.ts`) waits for a new digest as before.
 * - no key, or any registry doubt: no override; Wrangler builds the Dockerfile exactly as
 *   it did before this step existed.
 *
 * An installation in staging mode may also use an image whose outside packages have moved, for up
 * to a day after its full build (`container-image-staging.ts`). No other deploy does.
 *
 * Classes that already have an image in `SAM_CONTAINER_IMAGE_OVERRIDES` are left alone. The
 * chosen references go into the generated env section, to `GITHUB_ENV` in CI (so the later
 * tail-consumer re-sync keeps them), and to `CONTAINER_IMAGE_DECISIONS_FILE` for the
 * installation engine.
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import * as TOML from '@iarna/toml';

import { fingerprintInputs } from './container-image-fingerprints';
import {
  analyzeDockerfile,
  composeImageKey,
  type ImageInputs,
  type InputFingerprints,
} from './container-image-inputs';
import { type ImageRecords, imageRecordsFromEnv } from './container-image-records';
import {
  BUILD_FLAGS,
  type CompiledFile,
  type ContainerTarget,
  dockerRegistry,
  fetchIo,
  ImageBuildError,
  positiveInteger,
  REGISTRY,
  type RegistryIo,
} from './container-image-registry';

export { BUILD_FLAGS, type ContainerTarget, ImageBuildError, type RegistryIo };
import {
  NO_BUILD,
  recordBuild,
  stagingMatch,
  type StagingNames,
  type StagingRule,
  stagingRule,
} from './container-image-staging';
import { createRolloutApi, type Rollout } from './container-rollout';
import { ACCOUNT_IMAGE_REFERENCE } from './installer-engine-prebuilt';
import { containerImageOverrides } from './sync-wrangler-config';
import { containerApplicationNames } from './wait-container-rollout';

export const DEFAULT_FINGERPRINT_TIMEOUT_MS = 180_000;
export const DEFAULT_REGISTRY_CREDENTIAL_MINUTES = 30;
export const MAX_REGISTRY_CREDENTIAL_MINUTES = 120;

/**
 * The files each Dockerfile copies in from this repository's own compile step. Listing one here
 * claims that no later build step reads it, only sets its mode (container-image-reuse.test.ts
 * checks that against the Dockerfiles).
 */
export const COMPILED_FILES: Readonly<Record<string, readonly CompiledFile[]>> = {
  'Dockerfile.vm-agent-container': [
    {
      source: 'container-artifacts/vm-agent-linux-amd64',
      destination: '/usr/local/bin/vm-agent',
      mode: 0o755,
    },
    {
      source: 'container-artifacts/vm-agent-version.json',
      destination: '/etc/sam/vm-agent-version.json',
      mode: 0o644,
    },
  ],
  'Dockerfile.compose-builder': [
    {
      source: 'container-artifacts/sam-builder-linux-amd64',
      destination: '/usr/local/bin/sam-builder',
      mode: 0o755,
    },
  ],
};

export type Outcome = 'reused' | 'appended' | 'built' | 'rebuild-by-wrangler';
/** Why, as fixed words: installation services store these with the job. */
export type Cause =
  | 'inputs-unchanged'
  | 'binaries-changed'
  | 'inputs-changed'
  | 'staging-recent-image'
  | 'staging-recent-base'
  | 'records-unreadable'
  | 'rollout-failed'
  | 'rollout-unreadable'
  | 'append-failed'
  | 'inputs-not-keyable'
  | 'fingerprint-failed'
  | 'registry-unreadable'
  | 'push-failed';

export interface Decision {
  className: string;
  key: string | null;
  outcome: Outcome;
  cause: Cause;
  reason: string;
  reference: string | null;
  seconds: number;
  /** Staging mode's exception was used: how long ago the image's full build started. */
  ageMinutes?: number;
}

export interface ResolveDeps {
  accountId: string;
  contextDir: string;
  registry: RegistryIo;
  records: ImageRecords;
  /** Only in an installation's staging mode. */
  staging?: StagingRule;
  fingerprint(dockerfile: string): Promise<InputFingerprints>;
  /**
   * True unless the application's latest container rollout is running or delivered its image
   * (`latestRolloutFailedIn`). Throws when that cannot be read. Either way the image is rebuilt
   * to a fresh digest so the deploy starts a new rollout: reusing the digest of a
   * failed rollout would start none, and the rollout gate would fail every deploy.
   */
  latestRolloutFailed(applicationName: string): Promise<boolean>;
  readFile(path: string): string;
  now(): number;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type Doubt = Pick<Decision, 'cause' | 'reason' | 'ageMinutes'>;

// `key` names all inputs of the image; `layers` leaves out the compiled files, if it has any. The
// `staging` names leave out what it installs from outside, which staging mode may ignore for a day.
async function imageKeys(
  target: ContainerTarget,
  deps: ResolveDeps
): Promise<{ key: string; layers?: string; staging: StagingNames } | Doubt> {
  const dockerfile = deps.readFile(join(deps.contextDir, target.dockerfile));
  const analysis = analyzeDockerfile(dockerfile);
  if (!analysis.ok)
    return { cause: 'inputs-not-keyable', reason: `inputs not keyable: ${analysis.reason}` };
  try {
    const fingerprints = await deps.fingerprint(dockerfile);
    const keyFor = (copies: string[], inputs: ImageInputs = analysis.inputs) =>
      composeImageKey({
        dockerfilePath: target.dockerfile,
        dockerfile,
        inputs: { ...inputs, copies },
        fingerprints,
        buildFlags: BUILD_FLAGS,
      });
    const { copies } = analysis.inputs;
    const compiled = new Set(COMPILED_FILES[target.dockerfile]?.map((file) => file.source));
    const uncompiled = copies.filter((path) => !compiled.has(path));
    // The Dockerfile is part of every key, so the versions it asks for still count.
    const own: ImageInputs = { ...analysis.inputs, apt: [], urls: [], npm: [], pypi: [] };
    return {
      key: keyFor(copies),
      ...(compiled.size ? { layers: `layers-${keyFor(uncompiled)}` } : {}),
      staging: {
        tag: `staging-inputs-${keyFor(copies, own)}`,
        ...(compiled.size ? { layers: `staging-layers-${keyFor(uncompiled, own)}` } : {}),
      },
    };
  } catch (error) {
    return { cause: 'fingerprint-failed', reason: `fingerprint failed: ${message(error)}` };
  }
}

/** Why nothing recorded may be deployed again, or null. */
async function rolloutDoubt(target: ContainerTarget, deps: ResolveDeps): Promise<Doubt | null> {
  try {
    return (await deps.latestRolloutFailed(target.repository))
      ? {
          cause: 'rollout-failed',
          reason:
            'no rollout is known to have delivered the image; building a fresh digest to roll out',
        }
      : null;
  } catch (error) {
    return {
      cause: 'rollout-unreadable',
      reason: `rollout state unreadable (${message(error)}); building a fresh digest`,
    };
  }
}

/** `recent` and `builtAt` belong to staging mode (`StagingMatch`). */
type Found = { why: Doubt; builtAt?: number; recent?: true } & (
  { same: string } | { base: string }
);

/** The digest an earlier deploy recorded for these inputs, else one to append to, else why not. */
async function recordedImage(
  target: ContainerTarget,
  repository: string,
  names: { tag: string; layers?: string; staging: StagingNames },
  deps: ResolveDeps
): Promise<Found | Doubt> {
  const doubt = await rolloutDoubt(target, deps);
  if (doubt) return doubt;
  try {
    const same = await deps.records.read(repository, names.tag);
    if (same) return { same, why: { cause: 'inputs-unchanged', reason: 'inputs unchanged' } };
    const base = names.layers ? await deps.records.read(repository, names.layers) : null;
    if (base) {
      // Without its build time the base is still current; the image only gets no staging record.
      const build = await deps.staging?.records
        .readBuild(repository, names.staging.layers ?? '')
        .catch(() => null);
      return {
        base,
        why: { cause: 'binaries-changed', reason: 'only compiled binaries changed' },
        builtAt: build?.digest === base ? build.builtAt : undefined,
      };
    }
    const recent =
      deps.staging && (await stagingMatch(deps.staging, repository, names.staging, deps.now));
    if (recent) return recent;
  } catch (error) {
    return { cause: 'records-unreadable', reason: `image records unreadable: ${message(error)}` };
  }
  return NOT_RECORDED;
}

const NOT_RECORDED: Doubt = {
  cause: 'inputs-changed',
  reason: 'no recorded image for these inputs',
};

/** Decide one image. Only a failed build throws; every other doubt rebuilds via Wrangler. */
export async function resolveContainerImage(
  target: ContainerTarget,
  deps: ResolveDeps
): Promise<Decision> {
  const started = deps.now();
  const keys = await imageKeys(target, deps);
  const decide = (outcome: Outcome, why: Doubt, reference: string | null): Decision => ({
    className: target.className,
    key: 'key' in keys ? keys.key : null,
    outcome,
    ...why,
    reference,
    seconds: Math.round((deps.now() - started) / 1000),
  });
  if ('cause' in keys) return decide('rebuild-by-wrangler', keys, null);

  const repository = `${REGISTRY}/${deps.accountId}/${target.repository}`;
  const tag = `inputs-${keys.key}`;
  const reference = (digest: string) => {
    const value = `${repository}@${digest}`;
    if (!ACCOUNT_IMAGE_REFERENCE.test(value))
      throw new Error(`Unexpected image reference ${value}`);
    return value;
  };
  // Never fatal: an unwritten record costs a build, or leaves staging mode the record before it.
  const unwritten = (error: unknown) =>
    console.error(`Could not record ${target.className}: ${message(error)}`);
  const remember = async (names: string[], digest: string) => {
    for (const name of names) await deps.records.write(repository, name, digest).catch(unwritten);
  };
  const rememberBuild = async (names: string[], digest: string, builtAt?: number) => {
    for (const name of names)
      await recordBuild(deps.staging, repository, name, digest, builtAt).catch(unwritten);
  };

  const { layers, staging } = keys;
  const found = await recordedImage(target, repository, { tag, layers, staging }, deps);
  let why: Doubt = 'cause' in found ? found : NOT_RECORDED;
  if ('same' in found) {
    try {
      if (await deps.registry.has(repository, found.same))
        return decide('reused', found.why, reference(found.same));
    } catch (error) {
      const reason = `registry lookup failed: ${message(error)}`;
      return decide('rebuild-by-wrangler', { cause: 'registry-unreadable', reason }, null);
    }
  }
  if ('base' in found) {
    try {
      const files = COMPILED_FILES[target.dockerfile] ?? [];
      const pushTag = found.recent ? staging.tag : tag;
      const digest = await deps.registry.appendFiles(repository, found.base, pushTag, files);
      const image = reference(digest);
      // The packages of a recent base are not current, so the image must never match strictly.
      if (!found.recent) await remember([tag], digest);
      await rememberBuild([staging.tag], digest, found.builtAt);
      return decide('appended', found.why, image);
    } catch (error) {
      const reason = `append failed (${message(error)}); building in full`;
      why = { cause: 'append-failed', reason };
    }
  }
  try {
    // Staging mode: timed before an uncached build, so no image looks newer than its packages.
    await rememberBuild(Object.values(staging), NO_BUILD.digest, NO_BUILD.builtAt);
    const builtAt = deps.now();
    const fresh = !!deps.staging || ['rollout-failed', 'rollout-unreadable'].includes(why.cause);
    const digest = await deps.registry.buildAndPush(target, repository, tag, fresh);
    const image = reference(digest);
    await remember(layers ? [tag, layers] : [tag], digest);
    await rememberBuild(Object.values(staging), digest, builtAt);
    return decide('built', why, image);
  } catch (error) {
    if (error instanceof ImageBuildError) throw error;
    const reason = `push failed: ${message(error)}`;
    return decide('rebuild-by-wrangler', { cause: 'push-failed', reason }, null);
  }
}

/**
 * Point the generated `[env.<environment>]` containers at the chosen images.
 * The env section must exist: the sync step generates it before this runs.
 */
export function applyImageOverrides(
  wranglerToml: string,
  environment: string,
  overrides: Record<string, string>
): string {
  containerImageOverrides(JSON.stringify(overrides));
  if (!Object.keys(overrides).length) return wranglerToml;
  const config = TOML.parse(wranglerToml) as {
    env?: Record<string, { containers?: { class_name: string; image: string }[] }>;
  };
  const containers = config.env?.[environment]?.containers;
  if (!containers?.length) throw new Error(`No generated containers in [env.${environment}]`);
  for (const className of Object.keys(overrides)) {
    const container = containers.find((candidate) => candidate.class_name === className);
    if (!container) throw new Error(`No generated container ${className} in [env.${environment}]`);
    container.image = overrides[className];
  }
  return TOML.stringify(config as TOML.JsonMap);
}

/**
 * Whether the running instances may lack the application's image: the highest-target rollout ended
 * without completing, or none is known to have completed for that image. The second happens when
 * Wrangler updated the application and stopped before it started the rollout; it would see no
 * change next time. An application that was only ever created has no rollout either, so the second
 * deploy of a new installation builds once more.
 */
export function latestRolloutFailedIn(
  history: Pick<Rollout, 'status' | 'target_version' | 'targetImage'>[],
  applicationImage?: string
): boolean {
  const latest = [...history].sort((a, b) => b.target_version - a.target_version)[0];
  if (!latest) return true;
  if (latest.status === 'completed')
    return !applicationImage || latest.targetImage !== applicationImage;
  return ['failed', 'cancelled', 'canceled'].includes(latest.status);
}

export function summaryMarkdown(decisions: Decision[]): string {
  const rows = decisions.map(
    (d) =>
      `| ${d.className} | ${d.outcome} | ${d.reason.replace(/[|\r\n]+/g, ' ')} | ${d.key ? d.key.slice(0, 16) : '-'} | ${d.reference ? d.reference.split('@')[1].slice(0, 19) : '-'} | ${d.seconds}s |`
  );
  return [
    '### Container images',
    '',
    '| Class | Outcome | Reason | Key | Digest | Time |',
    '|---|---|---|---|---|---|',
    ...rows,
    '',
  ].join('\n');
}

/** No records: every image is built. */
const NO_RECORDS: ImageRecords = { read: async () => null, write: async () => undefined };

/** The step as deploys run it, on the checkout at `root`. */
export async function resolveCheckoutImages(root: string, env: NodeJS.ProcessEnv): Promise<void> {
  const contextDir = join(root, 'apps/api');
  const tomlPath = join(contextDir, 'wrangler.toml');
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  const worker = env.API_WORKER_NAME;
  const environment = env.DEPLOY_ENV;
  const token = env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !token || !worker || !environment)
    throw new Error(
      'CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, API_WORKER_NAME and DEPLOY_ENV are required'
    );
  const toml = readFileSync(tomlPath, 'utf8');
  const topLevel = TOML.parse(toml) as { containers?: { class_name: string; image: string }[] };
  const names = containerApplicationNames(toml, worker, environment);
  const given = containerImageOverrides(env.SAM_CONTAINER_IMAGE_OVERRIDES ?? '');
  const targets: ContainerTarget[] = (topLevel.containers ?? [])
    .map((container, index) => ({
      className: container.class_name,
      dockerfile: container.image.replace(/^\.\//, ''),
      repository: names[index],
    }))
    .filter((target) => !Object.hasOwn(given, target.className));
  const timeoutMs = positiveInteger(
    env,
    'CONTAINER_IMAGE_FINGERPRINT_TIMEOUT_MS',
    DEFAULT_FINGERPRINT_TIMEOUT_MS
  );
  const io = fetchIo(timeoutMs);
  const registry = dockerRegistry({
    root,
    contextDir,
    credentialMinutes: positiveInteger(
      env,
      'CONTAINER_REGISTRY_CREDENTIAL_MINUTES',
      DEFAULT_REGISTRY_CREDENTIAL_MINUTES,
      MAX_REGISTRY_CREDENTIAL_MINUTES
    ),
  });
  let records = NO_RECORDS;
  let staging: StagingRule | undefined;
  try {
    const signed = imageRecordsFromEnv(env, join(root, '.wrangler', 'container-image-records'));
    staging = stagingRule(env, signed);
    records = signed;
  } catch (error) {
    console.error(`No image is reused: ${message(error)}`);
  }
  const deps: ResolveDeps = {
    accountId,
    contextDir,
    registry,
    records,
    staging,
    latestRolloutFailed: async (applicationName) => {
      // A fresh deadline per read: an earlier image's build can take minutes.
      const rollouts = createRolloutApi(accountId, token, AbortSignal.timeout(timeoutMs));
      const application = (await rollouts.applications([applicationName])).find(
        (a) => a.name === applicationName
      );
      if (!application) return false; // First install: nothing to roll out again.
      return latestRolloutFailedIn(await rollouts.rollouts(application.id), application.image);
    },
    readFile: (path) => readFileSync(path, 'utf8'),
    now: Date.now,
    fingerprint: (dockerfile) => {
      const analysis = analyzeDockerfile(dockerfile);
      if (!analysis.ok) return Promise.reject(new Error(analysis.reason));
      return Promise.race([
        fingerprintInputs({ contextDir, inputs: analysis.inputs, io, uv: env.UV_BIN || 'uv' }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs).unref()
        ),
      ]);
    },
  };
  const decisions: Decision[] = [];
  try {
    // Sequential: two concurrent multi-GB builds and pushes compete for one runner.
    for (const target of targets) decisions.push(await resolveContainerImage(target, deps));
  } finally {
    registry.dispose();
  }
  const overrides = {
    ...given,
    ...Object.fromEntries(
      decisions.filter((d) => d.reference).map((d) => [d.className, d.reference as string])
    ),
  };
  writeFileSync(tomlPath, applyImageOverrides(toml, environment, overrides), 'utf8');
  // The installation engine has no GITHUB_ENV; it reads the decisions from this file.
  if (env.CONTAINER_IMAGE_DECISIONS_FILE)
    writeFileSync(env.CONTAINER_IMAGE_DECISIONS_FILE, JSON.stringify(decisions), 'utf8');
  if (env.GITHUB_ENV)
    appendFileSync(env.GITHUB_ENV, `SAM_CONTAINER_IMAGE_OVERRIDES=${JSON.stringify(overrides)}\n`);
  const summary = summaryMarkdown(decisions);
  console.log(summary);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    await resolveCheckoutImages(resolve(import.meta.dirname, '../..'), process.env);
  } catch (error) {
    console.error(message(error));
    process.exitCode = 1;
  }
}
