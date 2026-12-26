import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  dockerRegistry,
  fetchIo,
  isolatedEnvironment,
  positiveInteger,
  type ProcessRun,
} from './container-image-registry.js';
import {
  type ContainerTarget,
  containerTargets,
  DEFAULT_FINGERPRINT_TIMEOUT_MS,
  DEFAULT_REGISTRY_CREDENTIAL_MINUTES,
  ImageBuildError,
  MAX_REGISTRY_CREDENTIAL_MINUTES,
  type RecentBuilds,
  type RegistryIo,
  resolveContainerImage,
  resolveDeps,
} from './container-image-reuse.js';
import { createRolloutApi } from './container-rollout.js';
import type { ImageReceipts } from './installer-engine-cache.js';
import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  EngineCommandFailure,
  type EngineRunner,
  type InstallerEngineConfig,
} from './installer-engine-contract.js';

/**
 * A registry whose tags count only with this installation's own receipt: a tag is "present" when
 * the registry still serves exactly the digest this installation pushed for it. A missing receipt,
 * a missing tag or another digest reads as "no image", so the image is built and the tag repaired.
 */
export function receiptedRegistry(
  registry: RegistryIo,
  receipts: ImageReceipts,
  note: (line: string) => void
): RegistryIo {
  return {
    async lookup(repository, tag) {
      const recorded = await receipts.read(repository, tag);
      if (!recorded) return null;
      const served = await registry.lookup(repository, tag);
      if (served === recorded) return served;
      note(
        served
          ? `${repository}: registry digest is not the one this installation pushed`
          : `${repository}: the image this installation pushed is gone from the registry`
      );
      return null;
    },
    async buildAndPush(target, repository, tag) {
      const digest = await registry.buildAndPush(target, repository, tag);
      try {
        await receipts.write(repository, tag, digest);
      } catch {
        note(`${repository}: receipt not stored; the next deploy builds this image again`);
      }
      return digest;
    },
  };
}

/** How long staging mode may keep an image whose outside packages have moved on. Also the most. */
export const DEFAULT_STAGING_IMAGE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** The record of recent builds, kept in this installation's authenticated receipts. */
function receiptedBuilds(
  receipts: ImageReceipts,
  stagingMaxAgeMs: number | undefined,
  note: (line: string) => void
): RecentBuilds {
  return {
    stagingMaxAgeMs,
    // Unreadable is unknown: the image is built, which also replaces the record.
    read: (repository, ownKey) => receipts.readBuild(repository, ownKey).catch(() => null),
    write: (repository, ownKey, build) =>
      receipts
        .writeBuild(repository, ownKey, build)
        .catch(() => note(`${repository}: build record not updated`)),
  };
}

/**
 * Digest-pinned references for the container images this installation can reuse or has just
 * built, by class (container-image-reuse.ts makes each decision). Classes left out are built by
 * Wrangler, as every class was before. Only a failed image build fails the deploy.
 */
export async function reuseContainerImages(input: {
  config: InstallerEngineConfig;
  runner: EngineRunner;
  root: string;
  env: NodeJS.ProcessEnv;
  worker: string;
  receipts: ImageReceipts;
  /** Classes that already have a published prebuilt image. */
  imported: readonly string[];
  report(lines: string[]): void;
}): Promise<Record<string, string>> {
  const { config: c, runner, root, env } = input;
  const contextDir = join(root, 'apps/api');
  const references: Record<string, string> = {};
  const lines: string[] = [];
  let failure: EngineCommandFailure | undefined;
  let registry: ReturnType<typeof dockerRegistry> | undefined;
  try {
    const timeoutMs = positiveInteger(
      env,
      'CONTAINER_IMAGE_FINGERPRINT_TIMEOUT_MS',
      DEFAULT_FINGERPRINT_TIMEOUT_MS
    );
    const run: ProcessRun = async (executable, args, options = {}) => {
      failure = undefined;
      try {
        const stdout = await runner.run(
          { executable, args },
          {
            cwd: options.cwd ?? root,
            env: { ...(options.isolated ? isolatedEnvironment(env) : env), ...options.env },
            timeoutMs: options.isolated
              ? timeoutMs
              : (c.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS),
            input: options.input,
            // Echoed output is progress; the engine keeps only a scrubbed tail for a failure.
            discardOutput: options.echo,
            privateOutput: options.privateOutput,
          }
        );
        return { code: 0, stdout, stderr: '' };
      } catch (error) {
        if (!(error instanceof EngineCommandFailure)) throw error;
        failure = error;
        return { code: error.exitCode || 1, stdout: '', stderr: error.tail.join('\n') };
      }
    };
    registry = dockerRegistry({
      root,
      contextDir,
      credentialMinutes: positiveInteger(
        env,
        'CONTAINER_REGISTRY_CREDENTIAL_MINUTES',
        DEFAULT_REGISTRY_CREDENTIAL_MINUTES,
        MAX_REGISTRY_CREDENTIAL_MINUTES
      ),
      hostNetwork: !!env.WRANGLER_CI_OVERRIDE_NETWORK_MODE_HOST,
      run,
    });
    const note = (line: string) => {
      lines.push(line);
    };
    const deps = resolveDeps({
      accountId: c.accountId,
      contextDir,
      registry: receiptedRegistry(registry, input.receipts, note),
      recentBuilds: receiptedBuilds(
        input.receipts,
        // The only place the relaxed rule is turned on. Without it the full key decides alone.
        c.stagingMode === true
          ? positiveInteger(
              env,
              'CONTAINER_IMAGE_STAGING_MAX_AGE_MS',
              DEFAULT_STAGING_IMAGE_MAX_AGE_MS,
              DEFAULT_STAGING_IMAGE_MAX_AGE_MS
            )
          : undefined,
        note
      ),
      io: fetchIo(timeoutMs, runner.request, run),
      uv: env.UV_BIN || 'uv',
      timeoutMs,
      rolloutApi: () =>
        createRolloutApi(
          c.accountId,
          String(env.CLOUDFLARE_API_TOKEN),
          AbortSignal.timeout(timeoutMs),
          (url, init) => runner.request(String(url), init),
          c.cloudflareApiUrl
        ),
    });
    const targets: ContainerTarget[] = containerTargets(
      readFileSync(join(contextDir, 'wrangler.toml'), 'utf8'),
      input.worker,
      c.environment
    ).filter((target) => !input.imported.includes(target.className));
    // Sequential: concurrent multi-GB builds and pushes compete for one builder.
    for (const target of targets) {
      const decision = await resolveContainerImage(target, deps);
      lines.push(`${target.className}: ${decision.outcome} (${decision.reason})`);
      if (decision.reference) references[target.className] = decision.reference;
    }
  } catch (error) {
    // Wrangler's build of the same Dockerfile would fail too. Report Docker's own tail.
    if (error instanceof ImageBuildError) throw failure ?? error;
    lines.push('Image reuse stopped; Wrangler builds the remaining images');
  } finally {
    registry?.dispose();
    input.report(lines);
  }
  return references;
}
