/** Publish acknowledged sleep using the exact runtime/claim identity. */
import type { Env } from '../env';
import * as projectDataService from './project-data';
import {
  assertSleepRuntimeIdentity,
  SessionSleepRuntimeChangedError,
} from './session-sleep-runtime-identity';
import type { SleepWorkspace } from './session-sleep-workspace';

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
            runtimeGuard: {
              ...(allowFailedStartup ? { allowFailedStartup: true } : {}),
              projectId: workspace.projectId,
              userId: workspace.userId,
              workspaceId: workspace.id,
              nodeId: workspace.nodeId,
              evictionGeneration: workspace.evictionGeneration ?? null,
              claimId,
            },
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
