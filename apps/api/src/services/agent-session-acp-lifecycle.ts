/**
 * ProjectData ACP-session bookkeeping for `startSamAwareAgentSession`
 * (`agent-session-bootstrap.ts`): create the chat's ACP session, reset it for a fresh start
 * after a snapshot restore that could not resume the saved agent, and mark it running.
 */
import type { Env } from '../env';
import { log } from '../lib/logger';
import type { SamAwareAgentStartInput } from './agent-session-bootstrap';
import * as projectDataService from './project-data';
import { failedRestoreNotice } from './session-kept-save-messages';
import type { FailedRestoreReport } from './session-kept-saves';

/**
 * Run one bootstrap phase behind the caller's recovery-authority check.
 *
 * `calleeGuards: true` is for a phase whose only mutation is a node-agent request that
 * already receives `beforeExternalMutation` and runs it immediately before the request
 * leaves (`fetchNodeAgent`). Checking here as well would repeat the same check with only
 * reads in between, so the closer check is kept and this one is skipped.
 */
export async function runMaybePhased<T>(
  input: SamAwareAgentStartInput,
  name: string,
  fn: () => Promise<T>,
  options: { calleeGuards?: boolean } = {}
): Promise<T> {
  if (!options.calleeGuards) await input.beforeExternalMutation?.();
  return input.runPhase ? input.runPhase(name, fn) : fn();
}

export async function createAcpSessionWithLogging(
  env: Env,
  input: SamAwareAgentStartInput,
  agentSessionId: string
): Promise<string | null> {
  try {
    return await runMaybePhased(input, 'create_acp_session', () =>
      ensureAcpSessionWithEnv(env, input, agentSessionId)
    );
  } catch (err) {
    log.error('agent_session_bootstrap.acp_session_create_failed', {
      projectId: input.projectId,
      chatSessionId: input.chatSessionId,
      agentSessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** Why a snapshot wake starts the agent fresh instead of resuming its saved session. */
export type FreshStart =
  { reason: 'transcript_only' } | { reason: 'degraded_restore'; report: FailedRestoreReport };

/** No notice claims an exact restore (policy 2adacc8f); this one says that no files came back. */
const TRANSCRIPT_ONLY_NOTICE =
  "SAM could not restore this conversation's workspace: its last sleep saved no snapshot or Git recovery point. The agent is starting fresh in a new checkout and will read the persisted transcript before continuing. Files and uncommitted work from the previous workspace were not restored.";

/**
 * One id per agent session, save and outcome. A retry re-persists the same entry instead of adding
 * one; the same id with different text is refused. An Instant chat keeps its agent session across
 * wakes, so the save's generation tells two failed wakes apart.
 */
function freshStartNoticeId(agentSessionId: string, start: FreshStart): string {
  const base = `degraded-wake-${agentSessionId}`;
  if (start.reason === 'transcript_only') return base;
  return `${base}-${start.report.generation ?? 'none'}-${start.report.kind}`;
}

/**
 * Tell the chat the agent is starting fresh, and which files are missing.
 * The bootstrap calls this directly when the chat has no ACP session to reset, so the notice
 * never depends on ACP bookkeeping succeeding.
 */
export async function persistFreshStartNotice(
  env: Env,
  input: Pick<SamAwareAgentStartInput, 'projectId' | 'chatSessionId'>,
  agentSessionId: string,
  start: FreshStart
): Promise<void> {
  if (!input.chatSessionId) return;
  await projectDataService.persistMessage(
    env,
    input.projectId,
    input.chatSessionId,
    'system',
    start.reason === 'transcript_only' ? TRANSCRIPT_ONLY_NOTICE : failedRestoreNotice(start.report),
    null,
    freshStartNoticeId(agentSessionId, start)
  );
}

export async function prepareAcpSessionForFreshStart(
  env: Env,
  input: SamAwareAgentStartInput,
  agentSessionId: string,
  start: FreshStart
): Promise<string> {
  try {
    await persistFreshStartNotice(env, input, agentSessionId, start);
    const session = await runMaybePhased(input, 'prepare_acp_session_fresh_start', () =>
      projectDataService.prepareAcpSessionForFreshStart(env, input.projectId, agentSessionId, {
        actorType: input.actor.type,
        actorId: input.actor.id,
        reason:
          start.reason === 'transcript_only'
            ? `${input.actor.reasonPrefix} prepared fresh start after transcript-only sleep fallback`
            : `${input.actor.reasonPrefix} prepared fresh start after degraded snapshot restore`,
        workspaceId: input.workspaceId,
        nodeId: input.nodeId,
        metadata: {
          chatSessionId: input.chatSessionId ?? null,
          restoreSnapshotChatSessionId: input.restoreSnapshotChatSessionId ?? null,
          freshStartReason: start.reason,
        },
      })
    );
    return session.id;
  } catch (err) {
    log.error('agent_session_bootstrap.acp_session_prepare_fresh_start_failed', {
      projectId: input.projectId,
      chatSessionId: input.chatSessionId,
      agentSessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

export async function transitionAcpSessionToRunning(
  env: Env,
  input: SamAwareAgentStartInput,
  acpSessionId: string,
  agentSessionId: string,
  /**
   * Set after a snapshot restore: a failed ACP session may then be reset and retried, and the
   * reset re-persists the fresh-start notice for it. It must be the one the start already used, because that notice's message id is reused and a different text is refused.
   */
  snapshotRestoreRepair: FreshStart | null
): Promise<void> {
  const transition = () =>
    projectDataService.transitionAcpSession(env, input.projectId, acpSessionId, 'running', {
      actorType: input.actor.type,
      actorId: input.actor.id,
      reason: `${input.actor.reasonPrefix} started`,
      acpSdkSessionId: agentSessionId,
    });

  try {
    await runMaybePhased(input, 'mark_acp_session_running', transition);
    return;
  } catch (err) {
    if (!snapshotRestoreRepair) throw err;
    const existing = await projectDataService
      .getAcpSession(env, input.projectId, acpSessionId)
      .catch(() => null);
    if (existing?.status !== 'failed') throw err;
    log.warn('agent_session_bootstrap.acp_session_failed_before_restore_running_retry', {
      projectId: input.projectId,
      chatSessionId: input.chatSessionId,
      agentSessionId,
      acpSessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    await prepareAcpSessionForFreshStart(env, input, agentSessionId, snapshotRestoreRepair);
    await runMaybePhased(input, 'mark_acp_session_running_after_restore_repair', transition);
  }
}

async function ensureAcpSessionWithEnv(
  env: Env,
  input: SamAwareAgentStartInput,
  agentSessionId: string
): Promise<string | null> {
  if (!input.chatSessionId) return null;

  const existing = await projectDataService
    .getAcpSession(env, input.projectId, agentSessionId)
    .catch(() => null);
  if (existing?.id) return existing.id;

  const acpSession = await projectDataService.createAcpSession(
    env,
    input.projectId,
    input.chatSessionId,
    null,
    input.agentType,
    null,
    0,
    agentSessionId
  );

  await projectDataService.transitionAcpSession(env, input.projectId, acpSession.id, 'assigned', {
    actorType: input.actor.type,
    actorId: input.actor.id,
    reason: `${input.actor.reasonPrefix} assigned`,
    workspaceId: input.workspaceId,
    nodeId: input.nodeId,
  });

  return acpSession.id;
}
