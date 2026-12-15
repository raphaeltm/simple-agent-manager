/** Publish acknowledged sleep using the exact runtime/claim identity. */
import {
  type SessionSleepRuntimeGuard,
  sessionSleepRuntimeIsCurrent,
} from '@simple-agent-manager/project-data';

import type { Env } from '../env';
import * as projectDataService from './project-data';
import {
  assertSleepRuntimeIdentity,
  SessionSleepRuntimeChangedError,
} from './session-sleep-runtime-identity';
import type { SleepWorkspace } from './session-sleep-workspace';

/**
 * Keep guardedSessionSleep's admissibility check ahead of physical teardown while
 * delaying its visible sleeping mutation until the runtime acknowledges its stop.
 * In particular, a recovered failed startup chat has lost its old startup grant.
 */
export async function assertProjectDataSleepAllowed(
  env: Env,
  workspace: SleepWorkspace,
  claimId: string,
  allowFailedStartup = false
): Promise<void> {
  const chatSession = await projectDataService.getSession(
    env,
    workspace.projectId,
    workspace.chatSessionId
  );
  await assertSleepRuntimeIdentity(env, workspace);
  if (!chatSession) throw new Error('ProjectData chat session is missing');
  if (
    !(await sessionSleepRuntimeIsCurrent(
      env.DATABASE,
      workspace.chatSessionId,
      projectDataSleepRuntimeGuard(workspace, claimId, allowFailedStartup)
    ))
  )
    throw new SessionSleepRuntimeChangedError();
  // Already-sleeping chats are idempotent, as in ensureProjectDataSleeping.
  if (chatSession.status === 'sleeping') return;
  // Mirrors ProjectData's guardedSessionSleep local status/binding policy. The
  // post-stop guarded mutation still rechecks the full durable runtime claim.
  if (
    chatSession.workspaceId !== workspace.id ||
    !(
      chatSession.status === 'active' ||
      chatSession.status === 'stopped' ||
      (chatSession.status === 'failed' && allowFailedStartup)
    )
  )
    throw new SessionSleepRuntimeChangedError();
}

export async function ensureProjectDataSleeping(
  env: Env,
  workspace: SleepWorkspace,
  claimId?: string,
  allowFailedStartup = false
): Promise<void> {
  const chatSession = await projectDataService.getSession(
    env,
    workspace.projectId,
    workspace.chatSessionId
  );
  await assertSleepRuntimeIdentity(env, workspace);
  if (!chatSession) throw new Error('ProjectData chat session is missing');
  if (chatSession.status === 'sleeping') return;
  const slept = await projectDataService.sleepSession(
    env,
    workspace.projectId,
    workspace.chatSessionId,
    ...(claimId
      ? ([
          {
            ...(allowFailedStartup && chatSession.status === 'failed' ? { failedOnly: true } : {}),
            runtimeGuard: projectDataSleepRuntimeGuard(workspace, claimId, allowFailedStartup),
          },
        ] as const)
      : ([] as const))
  );
  if (slept) return;
  if (claimId) throw new SessionSleepRuntimeChangedError();
  const repaired = await projectDataService.getSession(
    env,
    workspace.projectId,
    workspace.chatSessionId
  );
  if (repaired?.status !== 'sleeping') {
    throw new Error('ProjectData refused the durable sleeping transition');
  }
}

function projectDataSleepRuntimeGuard(
  workspace: SleepWorkspace,
  claimId: string,
  allowFailedStartup: boolean
): SessionSleepRuntimeGuard {
  return {
    ...(allowFailedStartup ? { allowFailedStartup: true } : {}),
    projectId: workspace.projectId,
    userId: workspace.userId,
    workspaceId: workspace.id,
    nodeId: workspace.nodeId,
    evictionGeneration: workspace.evictionGeneration ?? null,
    claimId,
  };
}
