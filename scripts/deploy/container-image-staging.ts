/**
 * Staging mode's exception to `container-image-reuse.ts`: an image whose own inputs are unchanged
 * may be deployed although an outside package (apt, npm, PyPI, fetched URL) has moved, and new
 * SAM binaries may be appended to it, while its full build started less than a day ago.
 *
 * It uses records of its own, which carry the time that full build started. Neither a reuse nor an
 * append changes that time, and nothing found this way is ever recorded as current. Without staging
 * mode there is no `StagingRule`, so these records are neither read nor written.
 */
import { positiveInteger } from './container-image-registry';

/** How long an image may be kept after its full build started. A deploy can shorten it only. */
export const DEFAULT_STAGING_IMAGE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** An image, and when the full build that installed its outside packages started. */
export interface RecentBuild {
  digest: string;
  builtAt: number;
}

export interface BuildRecords {
  /** Null without a valid record that has a build time. Throws on doubt. */
  readBuild(repository: string, name: string): Promise<RecentBuild | null>;
  writeBuild(repository: string, name: string, build: RecentBuild): Promise<void>;
}

export interface StagingRule {
  maxAgeMs: number;
  records: BuildRecords;
}

/** Record names made from an image's own inputs alone; `layers` leaves out the compiled files. */
export interface StagingNames {
  tag: string;
  layers?: string;
}

/** What the rule allows: the image itself, or the full build to append new binaries to. */
export type StagingMatch = ({ same: string } | { base: string }) &
  RecentBuild & { ageMinutes: number };

/** The rule of a deploy the installation engine runs in staging mode, else undefined. */
export function stagingRule(
  env: NodeJS.ProcessEnv,
  records: BuildRecords
): StagingRule | undefined {
  if (env.CONTAINER_IMAGE_STAGING_MODE !== 'true') return undefined;
  const maxAgeMs = positiveInteger(
    env,
    'CONTAINER_IMAGE_STAGING_MAX_AGE_MS',
    DEFAULT_STAGING_IMAGE_MAX_AGE_MS,
    DEFAULT_STAGING_IMAGE_MAX_AGE_MS
  );
  return { maxAgeMs, records };
}

/** An image recorded for the same own inputs, else a full build to append to, else null. */
export async function stagingMatch(
  rule: StagingRule,
  repository: string,
  names: StagingNames,
  now: number
): Promise<StagingMatch | null> {
  const recent = async (name: string) => {
    const build = await rule.records.readBuild(repository, name);
    const age = build ? now - build.builtAt : Number.NaN;
    // A build time in the future is as unknown as a missing one.
    return build && age >= 0 && age < rule.maxAgeMs
      ? { digest: build.digest, builtAt: build.builtAt, ageMinutes: Math.floor(age / 60_000) }
      : null;
  };
  const same = await recent(names.tag);
  if (same) return { ...same, same: same.digest };
  const base = names.layers ? await recent(names.layers) : null;
  return base && { ...base, base: base.digest };
}

/** Does nothing outside staging mode, or for an image whose build time is unknown. */
export async function recordBuild(
  rule: StagingRule | undefined,
  repository: string,
  names: string[],
  digest: string,
  builtAt: number | undefined
): Promise<void> {
  if (!rule || builtAt === undefined) return;
  for (const name of names) await rule.records.writeBuild(repository, name, { digest, builtAt });
}

/** The decision's words for a match of this rule, with the age that installations store. */
export function stagingReason(match: StagingMatch) {
  const { ageMinutes } = match;
  const age = `${Math.floor(ageMinutes / 60)} h ${ageMinutes % 60} min`;
  const [cause, changed] =
    'same' in match
      ? (['staging-recent-image', 'outside packages'] as const)
      : (['staging-recent-base', 'compiled binaries and outside packages'] as const);
  return {
    cause,
    reason: `staging mode: only ${changed} changed, full build ${age} ago`,
    ageMinutes,
  };
}
