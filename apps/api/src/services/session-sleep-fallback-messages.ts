/**
 * What SAM tells the user, and the woken agent, about a bounded sleep fallback.
 *
 * The wording is deliberately literal: it says what was kept, what was not, and never
 * promises an exact reconstruction. System messages render as preformatted text in the
 * chat (`SystemMessageBubble`), so these are plain text, not Markdown.
 */
import type {
  SessionSleepBlockedReason,
  SessionSleepFallbackRecord,
} from './session-sleep-episode';

const SHORT_COMMIT_LENGTH = 12;

function shortCommit(commit: string): string {
  return commit.slice(0, SHORT_COMMIT_LENGTH);
}

function minutesBetween(fromIso: string | null, toIso: string): number | null {
  const from = Date.parse(fromIso ?? '');
  const to = Date.parse(toIso);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return null;
  return Math.max(1, Math.round((to - from) / 60_000));
}

function attemptsSummary(record: SessionSleepFallbackRecord): string {
  const attempts = `${record.failedAttempts} attempt${record.failedAttempts === 1 ? '' : 's'}`;
  const minutes = minutesBetween(record.episodeStartedAt, record.decidedAt);
  return minutes === null
    ? attempts
    : `${attempts} over ${minutes} minute${minutes === 1 ? '' : 's'}`;
}

function lastErrorClause(record: SessionSleepFallbackRecord): string {
  return record.lastError ? ` Last error: ${record.lastError}` : '';
}

/** The time comes from the machine's manifest and ends up in a prompt, so only a real time is shown. */
function capturedClause(capturedAt: string | null): string {
  const time = Date.parse(capturedAt ?? '');
  return Number.isFinite(time) ? ` (saved ${new Date(time).toISOString()})` : '';
}

function gitLocation(record: SessionSleepFallbackRecord): string {
  const point = record.recoveryPoint;
  if (!point) return 'the saved Git commit';
  const commit = `commit ${shortCommit(point.commit)}`;
  if (point.branch) return `branch ${point.branch} at ${commit}`;
  return point.detached ? `${commit} (detached HEAD)` : commit;
}

/** Deterministic message id, so a replayed sweep or a roll-forward lands the notice once. */
export function sessionSleepNoticeId(
  kind: 'fallback' | 'blocked',
  chatSessionId: string,
  episodeKey: string
): string {
  return `sleep-${kind}-${chatSessionId}-${episodeKey}`;
}

/** The chat notice persisted before a fallback sleep releases the workspace. */
export function sessionSleepFallbackNotice(record: SessionSleepFallbackRecord): string {
  const point = record.recoveryPoint;
  if (!point)
    return [
      'SAM is terminating this idle workspace after repeated snapshot failures to stop using compute. Cleanup will retry until runtime removal is confirmed.',
      `Saving a complete snapshot failed after ${attemptsSummary(record)}.${lastErrorClause(record)}`,
      'Kept: this conversation and any successful backups. An exact Git or filesystem restore was not verified.',
      'Potentially lost: unpublished files, uncommitted work, installed tools and the agent’s saved session state.',
      'Continue in a fresh workspace from this transcript: send a message if this chat is sleeping, or fork the conversation if it has already ended. The agent rebuilds its context from the transcript; it cannot promise an exact restore.',
    ].join('\n\n');
  if (point.snapshotStatus === 'available' && point.degradation === 'none') {
    return [
      'SAM is putting this session to sleep using its last complete snapshot.',
      '',
      `Saving a fresh snapshot failed after ${attemptsSummary(record)}, so SAM is releasing the workspace to stop using compute. Cleanup retries until runtime removal is confirmed.${lastErrorClause(record)}`,
      '',
      `Kept: this conversation and the complete snapshot${capturedClause(point.capturedAt)}, including ${gitLocation(record)}.`,
      'Not kept: any change made after that snapshot was saved, and what no snapshot holds: files Git ignores, and files outside the repository and the home folder.',
      '',
      'Send a message to wake it. SAM restores that snapshot, and the agent starts a new session that rebuilds its context from this conversation.',
    ].join('\n');
  }
  return [
    'SAM is putting this session to sleep without saving all of its files.',
    '',
    `Saving a complete snapshot failed after ${attemptsSummary(record)}. Sleep should not keep a machine running forever, so SAM is releasing the workspace and keeping a recovery point instead. Cleanup retries until runtime removal is confirmed.${lastErrorClause(record)}`,
    '',
    'Kept:',
    '- this conversation',
    `- the repository: ${gitLocation(record)}, with its uncommitted changes${capturedClause(point.capturedAt)}`,
    '',
    'Not kept:',
    point.homeSaved
      ? '- files in the home folder that the snapshot skipped, and the agent’s own session, which starts new'
      : '- the home folder, including installed tools and the agent’s own session files',
    '- files Git ignores, also inside the repository, and anything outside the repository and the home folder, such as /tmp',
    '- any change made after the recovery point was saved',
    '',
    'Send a message to wake it. SAM starts a fresh workspace at that commit, and the agent rebuilds its context from this conversation instead of resuming its old session.',
  ].join('\n');
}

const BLOCKED_REASON_TEXT: Record<SessionSleepBlockedReason, string> = {
  teardown_unconfirmed: 'the workspace stop or its recovery point could not be confirmed',
  runtime_changed: 'the workspace runtime changed during teardown',
  no_git_baseline: 'no saved snapshot records which Git commit the workspace is on',
  commit_objects_unavailable:
    'the saved Git commit was not kept with its objects, so a new workspace may not be able to restore it',
  recovery_point_expired: 'the last saved snapshot has expired',
  unsupported_runtime: 'the earlier Instant sleep attempt required a complete snapshot',
  retry_ceiling: 'saving the recovery point kept failing',
};

/** The chat notice persisted when the episode ends without releasing the workspace. */
export function sessionSleepBlockedNotice(
  record: SessionSleepFallbackRecord,
  _runtime: string
): string {
  const reason = record.blockedReason ?? 'retry_ceiling';
  if (reason === 'runtime_changed') {
    return (
      'SAM blocked the old sleep attempt because this workspace runtime changed. ' +
      'The replacement runtime has been left alone, and the previous checkpoint is retained. ' +
      'Check the current workspace before sleeping or restarting the session again.'
    );
  }
  if (reason === 'teardown_unconfirmed') {
    return [
      'SAM could not finish putting this session to sleep.',
      `The workspace stop or recovery point could not be confirmed within the sleep budget.${lastErrorClause(record)}`,
      'Runtime cleanup is still pending. SAM will retry guarded cleanup while the session is idle until runtime removal is confirmed.',
      'The conversation and saved backups are retained. Unpublished filesystem changes and agent session state may be lost; continuation may require a fresh workspace rebuilt from the transcript.',
    ].join('\n\n');
  }
  return [
    'An earlier sleep attempt could not retain an exact recovery point.',
    `Saving a snapshot failed after ${attemptsSummary(record)}: ${BLOCKED_REASON_TEXT[reason]}.${lastErrorClause(record)}`,
    'SAM will retry guarded runtime cleanup while this session is idle, even without an exact Git or filesystem recovery point. Runtime removal is not yet confirmed.',
    'The conversation and successful backups are retained. Unpublished filesystem changes and agent session state may be lost. Send a message when sleeping, or fork an ended conversation, to continue in a fresh workspace from the transcript.',
  ].join('\n\n');
}

export const SESSION_RECOVERY_INITIAL_PROMPT =
  'Resume this sleeping conversation from the persisted transcript. Use sessions_read method messages for this chat session before relying on memory. Do not repeat prior work; wait for and answer the latest queued follow-up message.';

const NO_EXTERNAL_REPLAY =
  'Do not repeat actions with effects outside this workspace that the transcript shows already happened, such as pushes, pull requests, deployments, messages, or API calls. If you cannot tell whether one happened, check first';

/**
 * The first prompt for interrupted work after runtime loss: the runtime was lost
 * mid-task (an eviction), so the agent must carry on with its task, not wait.
 */
export const SESSION_RECOVERY_CONTINUE_TASK_PROMPT = [
  'Resume your interrupted work from the persisted transcript. Use sessions_read method messages for this chat session before relying on memory.',
  '',
  'Your previous workspace was stopped. Continue the task from where the transcript ends, without redoing work it shows is finished. Follow any newer human directions in the transcript before continuing.',
  '',
  'Check the saved transcript and workspace first. If the work already finished or control had returned to the human with nothing still in flight, do not invent new work; wait for their next message.',
  '',
  `${NO_EXTERNAL_REPLAY}.`,
].join('\n');

/**
 * Sent to a chat whose turn was cut off by a restart of the VM agent on its machine
 * (`services/agent-restart-report.ts`). Unlike after a wake, the workspace is the same one.
 */
export const AGENT_RESTART_CONTINUE_PROMPT = [
  'The SAM agent on this machine restarted and cut off your last turn. The workspace and its files are as you left them. Whatever you were running has been ended, and its result did not reach you.',
  '',
  'Continue from where you were cut off. If this conversation does not show your earlier work, read it first with sessions_read method messages for this chat session. Check the files and anything you had started before you repeat a step. Follow any newer human directions before continuing.',
  '',
  'If the work had already finished or control had returned to the human with nothing still in flight, do not invent new work; wait for their next message.',
  '',
  `${NO_EXTERNAL_REPLAY}.`,
].join('\n');

/**
 * What the woken agent does once it has caught up: answer the queued message that
 * caused the wake, or continue the assigned task whose runtime was lost.
 */
export type SessionRecoveryNextStep = 'answer_queued_message' | 'continue_assigned_task';

/**
 * The prompt for a wake whose snapshot restore resumed the saved agent session (LoadSession).
 * That session never receives the fresh-start prompt below. A queued message is already its
 * prompt; interrupted work in either session mode needs a continuation,
 * queued through durable prompt delivery (`services/restored-session-prompt.ts`).
 */
export function sessionRecoveryRestoredPrompt(nextStep: SessionRecoveryNextStep): string | null {
  return nextStep === 'continue_assigned_task' ? SESSION_RECOVERY_CONTINUE_TASK_PROMPT : null;
}

/**
 * The first prompt of a wake. After a fallback sleep it tells the agent which files to
 * expect, how to check them, and not to replay effects outside the workspace. Such a
 * wake always starts a new agent session (`session-snapshot-restore-response.ts`), so
 * the agent does receive it.
 */
export function sessionRecoveryInitialPrompt(
  record: SessionSleepFallbackRecord | null,
  nextStep: SessionRecoveryNextStep = 'answer_queued_message'
): string {
  const point = record?.outcome === 'slept' ? record.recoveryPoint : null;
  if (!point) {
    if (record?.outcome === 'slept')
      return [
        'Resume from the persisted transcript. Use sessions_read method messages for this chat before relying on memory.',
        'The previous idle workspace was terminated after bounded snapshot failures. Exact Git/filesystem recovery was not verified. Unpublished files and saved harness state may have been lost. This is a fresh agent session.',
        'Inspect the repository and transcript; reconstruct only missing work. Never claim an exact restore.',
        `${NO_EXTERNAL_REPLAY}.`,
        nextStep === 'continue_assigned_task'
          ? 'Continue only work still required by the transcript.'
          : 'Answer the latest queued follow-up message.',
      ].join('\n\n');
    return nextStep === 'continue_assigned_task'
      ? SESSION_RECOVERY_CONTINUE_TASK_PROMPT
      : SESSION_RECOVERY_INITIAL_PROMPT;
  }
  const complete = point.snapshotStatus === 'available' && point.degradation === 'none';
  const short = shortCommit(point.commit);
  const where = point.branch ? `on branch ${point.branch}` : 'in this repository';
  const alsoGone = point.homeSaved ? 'Files the snapshot skipped' : 'Files outside the repository';
  return [
    'Resume this sleeping conversation from the persisted transcript. Use sessions_read method messages for this chat session before relying on memory.',
    '',
    complete
      ? `Important: this session slept from its last complete snapshot${capturedClause(point.capturedAt)} because saving a fresh one failed. SAM restored that snapshot, so changes made after it are not in this workspace.`
      : `Important: this session slept through SAM's fallback, so its workspace was not fully saved. SAM restored commit ${point.commit} ${where} with the uncommitted changes from the recovery point${capturedClause(point.capturedAt)}. ${alsoGone}, files Git ignores, and any changes made after that point are gone.`,
    'You are starting a new agent session, so this transcript is your only record of the earlier work.',
    '',
    'Before continuing:',
    `1. Run git status and git log -1 to confirm the workspace is at commit ${short} ${where}. If it is not, tell the user what you found.`,
    '2. Compare the transcript with the files to find work that was lost, and redo only what is missing.',
    `3. ${NO_EXTERNAL_REPLAY} or ask the user.`,
    '',
    nextStep === 'continue_assigned_task'
      ? 'Then continue your assigned task from where the transcript ends.'
      : 'Then wait for and answer the latest queued follow-up message.',
  ].join('\n');
}

const ANSWER_QUEUED_FOLLOW_UP = /(?:wait for and )?answer the latest queued follow-up message/gi;

/**
 * The wake prompt above, rewritten as instructions for a fresh start whose own prompt is the
 * queued message (`services/fresh-start-queued-prompt.ts`). Every variant above names that
 * message the same way; only that clause changes, so the recovery guidance stays as written.
 */
export function sessionRecoveryInstructionsForQueuedMessage(recoveryPrompt: string): string {
  return recoveryPrompt.replace(
    ANSWER_QUEUED_FOLLOW_UP,
    (clause) =>
      `${clause.startsWith('A') ? 'A' : 'a'}nswer the latest queued follow-up message, which is this turn's prompt from the person`
  );
}
