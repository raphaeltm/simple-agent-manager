import type { VmAgentContainerRecoveryResult } from './vm-agent-container';
import {
  type LiveAgentResumeAuthority,
  liveAgentResumeCommitFence,
  loadLiveAgentResumeAuthority,
  persistLiveAgentResumed,
} from './vm-agent-container-agent-resume';
import {
  persistRuntimeRecovered,
  RUNTIME_STOPPED_MESSAGE,
  type RuntimeRecoveryContext,
  type RuntimeRecoveryTarget,
} from './vm-agent-container-recovery';
import {
  inspectRuntimeAgentSession,
  resumeInactiveRuntimeAgent,
  stopResumedRuntimeAgent,
} from './vm-agent-container-runtime';

export function stoppedRecoveryResult(): VmAgentContainerRecoveryResult {
  return {
    ok: false,
    status: 'stopped',
    code: 'RUNTIME_STOPPED',
    message: RUNTIME_STOPPED_MESSAGE,
  };
}

export function inactiveAgentResumeFailure(): VmAgentContainerRecoveryResult {
  return {
    ok: false,
    status: 'degraded',
    code: 'RUNTIME_RECOVERY_DEGRADED',
    message:
      'The stopped agent could not resume its existing context. Your follow-up has not been sent.',
  };
}

type RuntimeAgentInput = Parameters<typeof inspectRuntimeAgentSession>[0];

/** Errored mirrors require a usable host; other observations retain broad liveness. */
export function inspectObservedRuntimeAgent(
  input: RuntimeAgentInput,
  observed: LiveAgentResumeAuthority | null
): ReturnType<typeof inspectRuntimeAgentSession> {
  const options = observed?.status === 'error' ? { requireReadyHost: true } : undefined;
  return inspectRuntimeAgentSession(input, options);
}

/** Called only while the owning Container DO holds its lifecycle mutex. */
export async function reconcileObservedRuntimeAgent(
  input: RuntimeAgentInput,
  target: RuntimeRecoveryTarget,
  context: RuntimeRecoveryContext,
  observed: LiveAgentResumeAuthority | null,
  state: 'live' | 'inactive'
): Promise<VmAgentContainerRecoveryResult> {
  const authority = await loadLiveAgentResumeAuthority(input.env, target, context);
  if (!observed || !authority) return stoppedRecoveryResult();
  if (
    observed.status !== authority.status ||
    observed.stopped_at !== authority.stopped_at ||
    observed.suspended_at !== authority.suspended_at
  ) {
    // A queued caller may observe the first resume's ready host. A newer Stop
    // must instead win without another remote mutation.
    if (state !== 'inactive' || authority.status !== 'running') return stoppedRecoveryResult();
    const currentState = await inspectRuntimeAgentSession(input);
    if (currentState !== 'live') return stoppedRecoveryResult();
    state = currentState;
  }
  if (state === 'live') {
    return (await persistRuntimeRecovered(
      input.env,
      target,
      'none',
      liveAgentResumeCommitFence(target, context, authority)
    ))
      ? { ok: true, status: 'running' }
      : stoppedRecoveryResult();
  }
  if (authority.status !== 'stopped' && authority.status !== 'suspended')
    return stoppedRecoveryResult();
  return restoreInactiveAgent(input, target, context, authority);
}

async function restoreInactiveAgent(
  input: RuntimeAgentInput,
  target: RuntimeRecoveryTarget,
  context: RuntimeRecoveryContext,
  authority: LiveAgentResumeAuthority
): Promise<VmAgentContainerRecoveryResult> {
  const resumeAttemptId = crypto.randomUUID();
  let restored = false;
  try {
    restored = await resumeInactiveRuntimeAgent(
      input,
      resumeAttemptId,
      context.worktreePath ?? undefined
    );
  } catch {
    /* a failed agent restore is not a container crash */
  }
  if (!restored) return inactiveAgentResumeFailure();
  try {
    if (await persistLiveAgentResumed(input.env, target, context, authority))
      return { ok: true, status: 'running' };
  } catch (error) {
    await stopResumedRuntimeAgent(input, resumeAttemptId);
    throw error;
  }
  await stopResumedRuntimeAgent(input, resumeAttemptId);
  return stoppedRecoveryResult();
}
