/**
 * The `workspace_dispatch` step handler for the TaskRunner DO: send the reserved
 * workspace to its node's VM agent and retry transient failures within the
 * dispatch deadline. Split out of `workspace-steps.ts` (rule 18).
 */
import { log } from '../../lib/logger';
import { liveMachineSql } from '../../services/capacity-pool-precedence';
import { SessionRecoveryAuthorityRevokedError } from '../../services/session-recovery-authority';
import { computeBackoffMs, getRecoverySourceTaskGuard, isTransientError } from './helpers';
import type { TaskRunnerContext, TaskRunnerState } from './types';

type TaskRunnerProjectRepo = {
  repoProvider: string | null;
  repository: string;
};

async function loadTaskRunnerProjectRepo(
  state: TaskRunnerState,
  rc: TaskRunnerContext
): Promise<TaskRunnerProjectRepo | null> {
  return rc.env.DATABASE.prepare(
    `SELECT repo_provider AS repoProvider, repository FROM projects WHERE id = ?`
  )
    .bind(state.projectId)
    .first<TaskRunnerProjectRepo>();
}

async function createWorkspaceOnVmAgent(
  state: TaskRunnerState,
  rc: TaskRunnerContext,
  workspaceId: string,
  nodeId: string
): Promise<void> {
  const { signCurrentWorkspaceCallbackToken } = await import('../../services/jwt');
  const { createWorkspaceOnNode } = await import('../../services/node-agent');
  const { resolveWorkspaceGitSource } = await import('../../services/workspace-git-source');
  // Two independent reads (the workspace's callback generation, the project's repository).
  const [callbackToken, projectRepo] = await Promise.all([
    signCurrentWorkspaceCallbackToken(workspaceId, rc.env),
    loadTaskRunnerProjectRepo(state, rc),
  ]);
  const { drizzle } = await import('drizzle-orm/d1');
  const schema = await import('../../db/schema');
  const gitSource = await resolveWorkspaceGitSource(drizzle(rc.env.DATABASE, { schema }), {
    id: state.projectId,
    repoProvider: projectRepo?.repoProvider ?? 'github',
    repository: projectRepo?.repository ?? state.config.repository,
  });
  const checkoutBranch = state.config.outputBranch || state.config.branch;
  const baseBranch =
    checkoutBranch === state.config.branch ? state.config.defaultBranch : state.config.branch;
  const sourceTaskGuard = getRecoverySourceTaskGuard(state);
  await rc.assertRecoveryAuthority(state);
  const response = await createWorkspaceOnNode(
    nodeId,
    rc.env,
    state.userId,
    {
      workspaceId,
      repository: state.config.repository,
      branch: checkoutBranch,
      baseBranch,
      defaultBranch: state.config.defaultBranch || 'main',
      repoProvider: gitSource.repoProvider,
      cloneUrl: gitSource.cloneUrl,
      repositoryHost: gitSource.repositoryHost,
      repositoryPath: gitSource.repositoryPath,
      callbackToken,
      gitUserName: state.config.userName,
      gitUserEmail: state.config.userEmail,
      githubId: state.config.githubId,
      lightweight: state.config.workspaceProfile === 'lightweight',
      devcontainerConfigName: state.config.devcontainerConfigName ?? undefined,
      projectId: state.projectId,
      taskId: state.taskId,
      continuesWorkspaceId: state.config.sleptIn?.workspaceId,
    },
    {
      sourceTaskGuard,
      beforeExternalMutation: async () => {
        await rc.assertRecoveryAuthority(state);
      },
    }
  );
  await rc.assertRecoveryAuthority(state);
  if (!isWorkspaceDispatchAck(response, workspaceId)) {
    throw Object.assign(
      new Error(`Node Agent did not acknowledge workspace dispatch for ${workspaceId}`),
      { permanent: true }
    );
  }
}

function isWorkspaceDispatchAck(response: unknown, workspaceId: string): boolean {
  if (!response || typeof response !== 'object') {
    return false;
  }
  const record = response as Record<string, unknown>;
  return record.workspaceId === workspaceId;
}

export async function handleWorkspaceDispatch(
  state: TaskRunnerState,
  rc: TaskRunnerContext
): Promise<void> {
  await rc.updateD1ExecutionStep(state.taskId, 'workspace_dispatch');

  const nodeId = state.stepResults.nodeId;
  const workspaceId = state.stepResults.workspaceId;
  if (!nodeId || !workspaceId) {
    throw new Error('workspace_dispatch requires nodeId and workspaceId');
  }

  // Whether this is an own machine is read here, with a row every start reads anyway, so that the
  // agent launch needs no read of its own for it (`handleAgentSession`).
  const workspace = await rc.env.DATABASE.prepare(
    `SELECT dispatched_at,
            EXISTS (SELECT 1 FROM nodes n WHERE n.id = workspaces.node_id
              AND ${liveMachineSql('n')}) AS own_machine
       FROM workspaces WHERE id = ?`
  )
    .bind(workspaceId)
    .first<{ dispatched_at: string | null; own_machine: number }>();
  if (!workspace) {
    throw Object.assign(new Error(`Workspace ${workspaceId} not found for dispatch`), {
      permanent: true,
    });
  }

  state.stepResults.ownMachine = workspace.own_machine === 1; // saved with the state below

  if (workspace.dispatched_at) {
    state.workspaceDispatchAckedAt ??= Date.now();
    await rc.ctx.storage.put('state', state);
    await rc.advanceToStep(state, 'workspace_ready');
    return;
  }

  const now = Date.now();
  if (!state.workspaceDispatchStartedAt) {
    state.workspaceDispatchStartedAt = now;
  }

  const timeoutMs = rc.getWorkspaceDispatchTimeoutMs();
  const elapsedMs = now - state.workspaceDispatchStartedAt;
  if (elapsedMs > timeoutMs) {
    throw Object.assign(
      new Error(`Workspace dispatch was not acknowledged by node agent within ${timeoutMs}ms`),
      { permanent: true }
    );
  }

  state.workspaceDispatchAttempts += 1;
  state.workspaceDispatchLastAttemptAt = now;
  await rc.ctx.storage.put('state', state);

  try {
    await createWorkspaceOnVmAgent(state, rc, workspaceId, nodeId);
    const dispatchedAt = new Date().toISOString();
    await rc.env.DATABASE.prepare(
      `UPDATE workspaces SET dispatched_at = ?, updated_at = ? WHERE id = ?`
    )
      .bind(dispatchedAt, dispatchedAt, workspaceId)
      .run();
    state.workspaceDispatchAckedAt = Date.now();
    state.workspaceDispatchLastError = null;
    await rc.ctx.storage.put('state', state);
    await rc.advanceToStep(state, 'workspace_ready');
  } catch (err) {
    if (err instanceof SessionRecoveryAuthorityRevokedError) throw err;
    const errorMessage = err instanceof Error ? err.message : String(err);
    state.workspaceDispatchLastError = errorMessage;
    await rc.ctx.storage.put('state', state);

    if (!isTransientError(err)) {
      throw Object.assign(new Error(errorMessage), { permanent: true });
    }

    const dispatchStartedAt = state.workspaceDispatchStartedAt ?? Date.now();
    const elapsedAfterAttemptMs = Date.now() - dispatchStartedAt;
    const remainingMs = timeoutMs - elapsedAfterAttemptMs;
    if (remainingMs <= 0) {
      throw Object.assign(
        new Error(
          `Workspace dispatch was not acknowledged by node agent within ${timeoutMs}ms. Last error: ${errorMessage}`
        ),
        { permanent: true }
      );
    }

    const backoffMs = computeBackoffMs(
      state.workspaceDispatchAttempts - 1,
      rc.getWorkspaceDispatchBaseDelayMs(),
      rc.getWorkspaceDispatchMaxDelayMs()
    );
    const nextDelayMs = Math.min(backoffMs, remainingMs);
    await rc.ctx.storage.setAlarm(Date.now() + nextDelayMs);

    log.warn('task_runner_do.workspace_dispatch_retry_scheduled', {
      taskId: state.taskId,
      workspaceId,
      nodeId,
      attempts: state.workspaceDispatchAttempts,
      backoffMs: nextDelayMs,
      error: errorMessage,
    });
  }
}
