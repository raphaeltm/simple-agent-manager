// Allowlist sanitizers for what the builder container reports. The container is
// built for public CI logs, but nothing it says is trusted: each value is rebuilt
// from fields that passed a fixed-shape check, or dropped.
import type { BuildCheckpoint, BuildFailure, BuildTimings } from './types';

/** Loose shapes of container-reported JSON; every field is re-checked at runtime. */
export interface ReportedSourceIdentity {
  version: unknown;
  commit: unknown;
  tree: string;
  bundleSHA256: string;
  bundleBytes: number;
}
export interface ReportedTrust {
  version: unknown;
  source: unknown;
  archiveSHA256: string;
  installerSHA256: string;
  archiveBytes: number;
}
export interface ReportedFailure {
  step: string;
  code: number;
  reason: unknown;
  tail: unknown;
}
export interface ReportedCheckpoint {
  schemaVersion: unknown;
  fingerprint: string;
  completed: unknown;
  status: string;
  activePhase: unknown;
  timings: ReportedTimings | null | undefined;
}
export interface ReportedTimings {
  phases: Record<string, unknown> | null | undefined;
  commands: unknown;
}
interface ReportedCommand {
  phase: unknown;
  label: unknown;
  ms: unknown;
}
export interface SourceIdentity {
  version: 1;
  commit: string;
  tree: string;
  bundleSHA256: string;
  bundleBytes: number;
}

type Maybe<T> = T | null | undefined;
const PHASE = /^[a-z][a-z0-9-]{0,63}$/;

export function builderSafeSourceIdentity(
  value: Maybe<ReportedSourceIdentity>,
  commit: string
): SourceIdentity | undefined {
  if (
    !value ||
    value.version !== 1 ||
    value.commit !== commit ||
    !/^[a-f0-9]{40}$/.test(value.tree) ||
    !/^[a-f0-9]{64}$/.test(value.bundleSHA256) ||
    !Number.isSafeInteger(value.bundleBytes) ||
    value.bundleBytes <= 0 ||
    value.bundleBytes > 1073741824
  )
    return undefined;
  return {
    version: 1,
    commit,
    tree: value.tree,
    bundleSHA256: value.bundleSHA256,
    bundleBytes: value.bundleBytes,
  };
}
// Receipt written by the engine after it re-derived the staged Codex runtime's
// digest and size and matched them against every pin in the approved source.
export function builderSafeTrust(value: Maybe<ReportedTrust>) {
  if (
    !value ||
    value.version !== 2 ||
    value.source !== 'publisher' ||
    !/^[a-f0-9]{64}$/.test(value.archiveSHA256) ||
    !/^[a-f0-9]{64}$/.test(value.installerSHA256) ||
    !Number.isSafeInteger(value.archiveBytes) ||
    value.archiveBytes <= 0 ||
    value.archiveBytes > 314572800
  )
    return undefined;
  return {
    version: 2,
    source: 'publisher',
    archiveSHA256: value.archiveSHA256,
    archiveBytes: value.archiveBytes,
    installerSHA256: value.installerSHA256,
  };
}
export function builderSafeFailure(value: Maybe<ReportedFailure>): BuildFailure | undefined {
  if (!value || !['tools', 'source', 'bootstrap'].includes(value.step)) return undefined;
  const failure: BuildFailure = { step: value.step };
  if (Number.isSafeInteger(value.code) && value.code >= 0 && value.code <= 255)
    failure.code = value.code;
  if (typeof value.reason === 'string' && /^[A-Za-z0-9 ()]{1,120}$/.test(value.reason))
    failure.reason = value.reason;
  if (Array.isArray(value.tail)) {
    const tail = value.tail
      .filter((line): line is string => typeof line === 'string')
      .slice(-40)
      .map((line) => line.slice(0, 400));
    if (tail.length && tail.join('\n').length <= 16384) failure.tail = tail;
  }
  return failure;
}
export function builderSafeCheckpoint(
  value: Maybe<ReportedCheckpoint>
): BuildCheckpoint | undefined {
  if (
    !value ||
    value.schemaVersion !== 1 ||
    !/^[a-f0-9]{64}$/.test(value.fingerprint) ||
    !Array.isArray(value.completed) ||
    value.completed.length > 64 ||
    value.completed.some((x) => typeof x !== 'string' || !PHASE.test(x)) ||
    !['running', 'failed', 'completed'].includes(value.status)
  )
    return undefined;
  const activePhase = value.activePhase;
  if (activePhase !== undefined && (typeof activePhase !== 'string' || !PHASE.test(activePhase)))
    return undefined;
  const timings = builderSafeTimings(value.timings);
  return {
    schemaVersion: 1,
    fingerprint: value.fingerprint,
    completed: value.completed.filter((x): x is string => typeof x === 'string'),
    status: value.status,
    ...(activePhase ? { activePhase } : {}),
    ...(timings ? { timings } : {}),
  };
}
// Engine phase/command durations (fixed-word labels). Malformed timings are dropped; the checkpoint is kept.
export function builderSafeTimings(value: Maybe<ReportedTimings>): BuildTimings | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const ms = (x: unknown): x is number =>
    Number.isSafeInteger(x) && Number(x) >= 0 && Number(x) <= 86400000;
  const phases: Record<string, number> = {},
    entries = value.phases && typeof value.phases === 'object' ? Object.entries(value.phases) : [];
  if (entries.length > 64) return undefined;
  for (const [name, duration] of entries) {
    if (!PHASE.test(name) || !ms(duration)) return undefined;
    phases[name] = duration;
  }
  const commands: Maybe<ReportedCommand>[] = Array.isArray(value.commands) ? value.commands : [];
  if (
    commands.length > 80 ||
    commands.some(
      (c) =>
        !c ||
        typeof c.phase !== 'string' ||
        !/^(?:[a-z][a-z0-9-]{0,63})?$/.test(c.phase) ||
        typeof c.label !== 'string' ||
        !/^[a-z0-9][a-z0-9 .-]{0,159}$/.test(c.label) ||
        !ms(c.ms)
    )
  )
    return undefined;
  return {
    phases,
    commands: commands.map((c) => ({
      phase: String(c?.phase),
      label: String(c?.label),
      ms: Number(c?.ms),
    })),
  };
}

/** The setup handoff the container reported, when it is well-formed for this domain. */
export function builderSafeResult(
  result: { setupToken?: unknown; appUrl?: unknown } | undefined,
  baseDomain: string
): { setupToken: string; appUrl: string } | null {
  if (
    !result ||
    typeof result.setupToken !== 'string' ||
    result.setupToken.length < 16 ||
    result.setupToken.length > 4096 ||
    result.appUrl !== 'https://app.' + baseDomain
  )
    return null;
  return { setupToken: result.setupToken, appUrl: result.appUrl };
}
