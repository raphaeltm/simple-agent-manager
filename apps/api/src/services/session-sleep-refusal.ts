/**
 * What a person is told when an explicit sleep is refused.
 *
 * Shared by the chat Sleep route (`routes/chat-session-controls.ts`) and by Stop on a person's own
 * machine, which ends a chat by sleeping it (`services/own-machine-workspace-stop.ts`).
 */
import { AppError, errors } from '../middleware/error';
import { SessionSleepError, type SessionSleepErrorKind } from './session-sleep-errors';
import { isSafeSleepDeferral } from './session-sleep-execution';

const SLEEP_REFUSAL_MESSAGES: Record<
  Exclude<SessionSleepErrorKind, 'snapshot_size_limit'>,
  string
> = {
  claim_unavailable: 'Sleep is already in progress. Wait a moment and try again.',
  no_agent_session:
    'This workspace has no agent session to save. Start an agent before trying to sleep.',
  snapshot_incomplete:
    'Sleep could not save a complete snapshot. The required sleep will retry automatically; try again shortly.',
  snapshot_pending: 'The workspace snapshot is still being saved. Wait a moment and try again.',
  hibernate_timeout:
    'The workspace took too long to acknowledge sleep. It may still be saving; wait a moment and try again.',
};

const SNAPSHOT_SIZE_LIMIT_MESSAGE =
  'Sleep could not save all files because the snapshot size limit was exceeded. Reduce large files and try again.';

/**
 * The designed HTTP error for a refused sleep, or null for an unrelated fault (which the caller
 * rethrows so it stays a real 500). `overrides` replaces the message for a kind; `suffix` is
 * appended to every refusal.
 */
export function sleepRefusalAppError(
  error: unknown,
  options: { overrides?: Partial<Record<SessionSleepErrorKind, string>>; suffix?: string } = {}
): AppError | null {
  const withSuffix = (message: string) =>
    options.suffix ? `${message} ${options.suffix}` : message;
  if (error instanceof SessionSleepError) {
    const message =
      options.overrides?.[error.kind] ??
      (error.kind === 'snapshot_size_limit'
        ? SNAPSHOT_SIZE_LIMIT_MESSAGE
        : SLEEP_REFUSAL_MESSAGES[error.kind]);
    if (error.kind === 'snapshot_size_limit') {
      return new AppError(422, 'SNAPSHOT_SIZE_LIMIT', withSuffix(message));
    }
    return errors.conflict(withSuffix(message));
  }
  if (isSafeSleepDeferral(error)) return errors.conflict(withSuffix(error.message));
  return null;
}
