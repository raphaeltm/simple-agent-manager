// Validation of the builder's /start and /resume request bodies (builder.ts).
import type { BuilderJobConfig } from './types';

/** The start/resume request body; every field is validated before use. */
export interface JobInput {
  jobId: string;
  sourceCommit: string;
  environment: string;
  accountId: string;
  zoneId: string;
  zoneName: unknown;
  baseDomain: string;
  prefix: string;
  previousSourceCommit?: string;
  ownerEmail: string;
  workersDev?: { action: string; subdomain: string };
  adoption?: { stateBucket: string; takeover: boolean } | null;
  stagingMode?: unknown;
  historyReplaced?: unknown;
}
const domain = (x: unknown): x is string =>
  typeof x === 'string' &&
  x.length <= 253 &&
  x.includes('.') &&
  x.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));

/** Validates a /start body into the exact job config the engine receives, or null. */
export function validJob(
  input: JobInput | null,
  accountId: string | undefined
): BuilderJobConfig | null {
  if (
    !input ||
    typeof input !== 'object' ||
    !/^[a-f0-9]{32}$/.test(input.jobId) ||
    !/^[a-f0-9]{40}$/.test(input.sourceCommit) ||
    !(input.adoption === undefined
      ? ['production', 'staging'].includes(input.environment)
      : typeof input.environment === 'string' &&
        /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(input.environment)) ||
    !/^[a-f0-9]{32}$/.test(input.accountId) ||
    !/^[a-f0-9]{32}$/.test(input.zoneId) ||
    input.accountId !== accountId
  )
    return null;
  if (
    !domain(input.zoneName) ||
    !domain(input.baseDomain) ||
    (input.baseDomain !== input.zoneName && !input.baseDomain.endsWith('.' + input.zoneName)) ||
    !(input.adoption === undefined
      ? /^s[a-f0-9]{6}$/.test(input.prefix)
      : typeof input.prefix === 'string' &&
        /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(input.prefix)) ||
    (input.previousSourceCommit !== undefined &&
      !/^[a-f0-9]{40}$/.test(input.previousSourceCommit)) ||
    (input.stagingMode !== undefined && input.stagingMode !== true) ||
    // Crossing a replaced history needs a predecessor to cross from (history-replaced.ts).
    (input.historyReplaced !== undefined &&
      (input.historyReplaced !== true || input.previousSourceCommit === undefined)) ||
    typeof input.ownerEmail !== 'string' ||
    input.ownerEmail.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.ownerEmail)
  )
    return null;
  const workersDev = input.workersDev;
  if (
    !workersDev ||
    !['create', 'preserve'].includes(workersDev.action) ||
    typeof workersDev.subdomain !== 'string' ||
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(workersDev.subdomain)
  )
    return null;
  // A takeover of an existing deployment keeps that deployment's own names (installer-engine-adoption.ts).
  const adoption = input.adoption;
  if (
    adoption !== undefined &&
    (!adoption ||
      typeof adoption !== 'object' ||
      Object.keys(adoption).some((key) => key !== 'stateBucket' && key !== 'takeover') ||
      typeof adoption.stateBucket !== 'string' ||
      !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(adoption.stateBucket) ||
      typeof adoption.takeover !== 'boolean')
  )
    return null;
  return {
    workersDev: {
      action: workersDev.action === 'create' ? 'create' : 'preserve',
      subdomain: workersDev.subdomain,
    },
    ownerEmail: input.ownerEmail,
    sourceCommit: input.sourceCommit,
    accountId: input.accountId,
    zoneId: input.zoneId,
    zoneName: input.zoneName,
    baseDomain: input.baseDomain,
    environment: input.environment,
    prefix: input.prefix,
    ...(input.previousSourceCommit ? { previousSourceCommit: input.previousSourceCommit } : {}),
    ...(adoption
      ? { adoption: { stateBucket: adoption.stateBucket, takeover: adoption.takeover } }
      : {}),
    ...(input.stagingMode === true ? { stagingMode: true as const } : {}),
    ...(input.historyReplaced === true ? { historyReplaced: true as const } : {}),
  };
}
