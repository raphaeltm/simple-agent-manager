import { maybeJsonRecord, parseJsonRecord } from '../lib/runtime-validation';

/**
 * Expected sleep outcomes, translated by the person-facing chat route only.
 * Keep internal messages intact: scheduled retry accounting depends on them.
 * These are deliberately separate from isSafeSleepDeferral (rule 67).
 */
export type SessionSleepErrorKind =
  | 'claim_unavailable'
  | 'no_agent_session'
  | 'snapshot_incomplete'
  | 'snapshot_size_limit'
  | 'snapshot_pending'
  | 'hibernate_timeout';

export class SessionSleepError extends Error {
  constructor(
    readonly kind: SessionSleepErrorKind,
    message: string
  ) {
    super(message);
  }
}

/** VM-agent manifest reasons; never expose skipped paths or arbitrary remote text. */
export function snapshotExceedsSizeLimit(manifestJson: string | null | undefined): boolean {
  if (!manifestJson) return false;
  try {
    const manifest = parseJsonRecord(manifestJson, 'session snapshot manifest');
    return (
      Array.isArray(manifest.skipped) &&
      manifest.skipped.some((value: unknown) => {
        const entry = maybeJsonRecord(value);
        return [
          'entry exceeds size threshold',
          'staged entry exceeds size threshold',
          'snapshot budget exhausted',
        ].includes(String(entry?.reason));
      })
    );
  } catch {
    return false;
  }
}
