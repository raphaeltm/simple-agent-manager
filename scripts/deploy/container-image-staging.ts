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
export type StagingMatch = ({ same: string } | { base: string }) & {
  builtAt: number;
  /** Set for this rule only: the outside packages of the image are not known to be current. */
  recent: true;
  why: ReturnType<typeof stagingReason>;
};

/** The decision's words, with the age that installations store. */
function stagingReason(
  cause: 'staging-recent-image' | 'staging-recent-base',
  changed: string,
  ageMs: number
) {
  const ageMinutes = Math.floor(ageMs / 60_000);
  const age = `${Math.floor(ageMinutes / 60)} h ${ageMinutes % 60} min`;
  return {
    cause,
    reason: `staging mode: only ${changed} changed, full build ${age} ago`,
    ageMinutes,
  };
}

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
  now: () => number
): Promise<StagingMatch | null> {
  const recent = async (name: string) => {
    const build = await rule.records.readBuild(repository, name);
    // The clock after the read: a slow read must not carry an image past the limit.
    const age = build ? now() - build.builtAt : Number.NaN;
    // A build time in the future is as unknown as a missing one.
    return build && age >= 0 && age < rule.maxAgeMs ? { ...build, age } : null;
  };
  const same = await recent(names.tag);
  if (same)
    return {
      same: same.digest,
      builtAt: same.builtAt,
      recent: true,
      why: stagingReason('staging-recent-image', 'outside packages', same.age),
    };
  const base = names.layers ? await recent(names.layers) : null;
  return (
    base && {
      base: base.digest,
      builtAt: base.builtAt,
      recent: true,
      why: stagingReason('staging-recent-base', 'compiled binaries and outside packages', base.age),
    }
  );
}

/** Written before a full build: too old to match, so no earlier image stands in for a lost record. */
export const NO_BUILD: RecentBuild = { digest: `sha256:${'0'.repeat(64)}`, builtAt: 0 };

/** Does nothing outside staging mode, or for an image whose build time is unknown. */
export async function recordBuild(
  rule: StagingRule | undefined,
  repository: string,
  name: string,
  digest: string,
  builtAt: number | undefined
): Promise<void> {
  if (rule && builtAt !== undefined)
    await rule.records.writeBuild(repository, name, { digest, builtAt });
}
