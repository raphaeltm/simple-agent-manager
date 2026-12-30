import { taskExecutionStep } from '@simple-agent-manager/shared';
import { and, eq, inArray } from 'drizzle-orm';
import { type drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { startSamAwareAgentSession } from './agent-session-bootstrap';
import { resolveInstantSamToolsLocalAddress } from './instant-sam-tools-local-address';
import type {
  AcceptedInstantSession,
  LaunchInstantSessionInput,
  LaunchInstantSessionResult,
} from './instant-session';
import { signCurrentWorkspaceCallbackToken } from './jwt';
import {
  createWorkspaceOnNode,
  getCfContainerCreateWorkspaceTimeoutMs,
  waitForNodeAgentReady,
} from './node-agent';
import * as projectDataService from './project-data';
import { transferInitialPromptAttachments } from './prompt-attachments';
import { transitionTaskToTerminal } from './task-terminal-transition';
import {
  destroyVmAgentContainer,
  getVmAgentContainer,
  getVmAgentContainerConfig,
  launchVmAgentContainer,
  requireVmAgentContainer,
  runContainerPhase,
} from './vm-agent-container';
import { finalizeWorkspaceLifecycleClosure } from './workspace-lifecycle-finalizer';

type Db = ReturnType<typeof drizzle<typeof schema>>;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function continueInstantSessionLaunch(
  db: Db,
  env: Env,
  input: LaunchInstantSessionInput,
  accepted: AcceptedInstantSession
): Promise<LaunchInstantSessionResult> {
  await input.assertLaunchAllowed?.();
  requireVmAgentContainer(env);

  const config = getVmAgentContainerConfig(env);
  const defaultBranch = input.project.defaultBranch || 'main';
  const taskMode = input.taskMode ?? 'conversation';
  const {
    nodeId,
    workspaceId,
    chatSessionId,
    containerId,
    branch,
    workspaceName,
    workspaceDir,
    nodeCallbackToken,
    gitSource,
    startedAt,
  } = accepted;
  const vmAgentPort = config.vmAgentPort;
  const controlPlaneUrl = `https://api.${env.BASE_DOMAIN}`;
  const phaseDetail = { nodeId, workspaceId, containerId };
  log.info('instant_session.cold_start_started', phaseDetail);
  const node = { id: nodeId };

  try {
    const launchStart = Date.now();
    await runContainerPhase('launch', phaseDetail, () =>
      launchVmAgentContainer(
        env,
        nodeId,
        {
          nodeId,
          workspaceId,
          projectId: input.project.id,
          chatSessionId,
          repository: input.project.repository,
          branch,
          workspaceDir,
          controlPlaneUrl,
          vmAgentPort,
        },
        {
          nodeCallbackToken,
        }
      )
    );
    const launchDurationMs = Date.now() - launchStart;

    const agentReadyStart = Date.now();
    await runContainerPhase('wait_for_ready', phaseDetail, () =>
      waitForNodeAgentReady(nodeId, env)
    );
    const agentReadyDurationMs = Date.now() - agentReadyStart;

    const workspaceCreateStart = Date.now();
    const workspaceCallbackToken = await signCurrentWorkspaceCallbackToken(workspaceId, env);
    await runContainerPhase('create_workspace', phaseDetail, () =>
      createWorkspaceOnNode(
        nodeId,
        env,
        input.userId,
        {
          workspaceId,
          repository: input.project.repository,
          branch,
          baseBranch: defaultBranch,
          defaultBranch,
          repoProvider: gitSource.repoProvider,
          cloneUrl: gitSource.cloneUrl,
          repositoryHost: gitSource.repositoryHost,
          repositoryPath: gitSource.repositoryPath,
          callbackToken: workspaceCallbackToken,
          lightweight: true,
        },
        // The standalone vm-agent clones the repository synchronously inside
        // this request, so it gets the cf-container create budget instead of
        // the interactive node-agent default.
        { requestTimeoutMs: getCfContainerCreateWorkspaceTimeoutMs(env) }
      )
    );
    const workspaceCreateDurationMs = Date.now() - workspaceCreateStart;

    await transferInitialPromptAttachments({
      env,
      projectId: input.project.id,
      chatSessionId,
      userId: input.userId,
      nodeId,
      workspaceId,
      attachments: input.attachments ?? [],
      // Initial ACP rejection can dispose this container before any agent work.
      // Keep the upload source under the existing temporary-upload lifecycle.
      retainStaged: true,
    });
    // Hold SAM's own tools token OUTSIDE the container when the kill switch is on and this
    // container's agent advertises it can use the token-less internal address. The probe runs
    // against the just-created workspace; a probe that fails never delivers the token.
    const samToolsInternalAddress = await resolveInstantSamToolsLocalAddress(env, {
      nodeId,
      workspaceId,
      userId: input.userId,
    });
    const acpSessionCreateStart = Date.now();
    const phaseDurations = new Map<string, number>();
    const bootstrapResult = await startSamAwareAgentSession(db, env, {
      nodeId,
      workspaceId,
      projectId: input.project.id,
      userId: input.userId,
      chatSessionId,
      label: workspaceName,
      agentType: input.agentType,
      agentProfileId: input.agentProfileId ?? null,
      skillId: input.skillId ?? null,
      visibleInitialPrompt: input.initialPrompt,
      historicalContext: input.historicalContext,
      promptKind: taskMode === 'task' ? 'task' : 'conversation',
      taskContext: { taskId: input.taskId, taskMode, freshWorkspace: true },
      overrides: input.overrides,
      samToolsInternalAddress,
      // The real token is held by the container's Durable Object and attached to the token-less
      // internal address by the outbound interception handler, so it never enters the container.
      ...(samToolsInternalAddress
        ? {
            onInstantSamToolsAuth: async (agentSessionId: string, mcpToken: string) => {
              await getVmAgentContainer(env, nodeId).recordSamToolsAuth(agentSessionId, mcpToken);
            },
          }
        : {}),
      // Task-mode Instant sessions do not yet have the TaskRunner DO execution-timeout
      // watchdog. Keep this gap tracked by idea 01KXZNPR69JGK7S99KMPFCRZWJ and
      // tasks/backlog/2026-07-19-instant-launch-stuck-queued-on-disconnect.md plus
      // tasks/backlog/2026-07-19-instant-session-capacity-controls.md.
      actor: {
        type: 'system',
        id: input.userId,
        reasonPrefix: 'CF container instant session',
      },
      runPhase: async (name, fn) => {
        const phaseStart = Date.now();
        const result = await runContainerPhase(name, phaseDetail, fn);
        phaseDurations.set(name, Date.now() - phaseStart);
        return result;
      },
    });
    if (input.agentProfileId || input.skillId) {
      await db
        .update(schema.agentSessions)
        .set({
          agentProfileId: input.agentProfileId ?? null,
          skillId: input.skillId ?? null,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(schema.agentSessions.id, bootstrapResult.agentSessionId));
    }
    const acpSessionCreateDurationMs = Date.now() - acpSessionCreateStart;
    const acpSessionStartDurationMs =
      (phaseDurations.get('start_acp_session') ?? 0) +
      (phaseDurations.get('mark_acp_session_running') ?? 0);

    await db
      .update(schema.workspaces)
      .set({ dispatchedAt: new Date().toISOString(), updatedAt: new Date().toISOString() })
      .where(eq(schema.workspaces.id, workspaceId));

    await db
      .update(schema.tasks)
      .set({
        status: 'in_progress',
        executionStep: taskExecutionStep('running'),
        workspaceId,
        autoProvisionedNodeId: nodeId,
        updatedAt: new Date().toISOString(),
      })
      // The async start can report terminal failure before its accepted HTTP
      // response reaches this request. Preserve that callback's outcome.
      .where(
        and(
          eq(schema.tasks.id, input.taskId),
          inArray(schema.tasks.status, ['queued', 'delegated', 'in_progress'])
        )
      );

    const totalDurationMs = Date.now() - startedAt;
    const preContainerDurationMs = launchStart - startedAt;
    const timings = {
      totalDurationMs,
      preContainerDurationMs,
      containerLaunchDurationMs: launchDurationMs,
      setupDurationMs: totalDurationMs,
      installDurationMs: launchDurationMs,
      agentReadyDurationMs,
      workspaceCreateDurationMs,
      acpSessionCreateDurationMs,
      acpSessionStartDurationMs,
    };
    log.info('instant_session.cold_start_complete', { ...phaseDetail, ...timings });

    return {
      taskId: input.taskId,
      nodeId,
      workspaceId,
      projectId: input.project.id,
      chatSessionId,
      agentSessionId: bootstrapResult.agentSessionId,
      acpSessionId: bootstrapResult.acpSessionId ?? bootstrapResult.agentSessionId,
      agentType: input.agentType,
      containerId,
      processId: containerId,
      runtime: 'cf-container',
      workspaceUrl: accepted.workspaceUrl,
      timings,
    };
  } catch (err) {
    const message = errorMessage(err);
    const failedAt = new Date().toISOString();
    await transitionTaskToTerminal(env, {
      taskId: input.taskId,
      projectId: input.project.id,
      status: 'failed',
      reason: message,
      source: 'instant_session.launch',
      expectedWorkspaceId: workspaceId,
      expectedChatSessionId: chatSessionId,
      executionStep: 'launch_failed',
      fillMissingStartedAt: false,
      stopWorkspace: false,
    }).catch((updateErr) => {
      log.warn('instant_session.task_error_update_failed', {
        taskId: input.taskId,
        error: errorMessage(updateErr),
      });
    });
    await projectDataService
      .failSession(env, input.project.id, chatSessionId, message)
      .catch((updateErr) => {
        log.warn('instant_session.chat_error_update_failed', {
          taskId: input.taskId,
          chatSessionId,
          error: errorMessage(updateErr),
        });
      });
    await db
      .update(schema.workspaces)
      .set({
        status: 'error',
        errorMessage: message,
        updatedAt: failedAt,
      })
      .where(eq(schema.workspaces.id, workspaceId))
      .catch((updateErr) => {
        log.warn('instant_session.workspace_error_update_failed', {
          workspaceId,
          error: errorMessage(updateErr),
        });
      });
    await db
      .update(schema.nodes)
      .set({
        status: 'error',
        healthStatus: 'unhealthy',
        errorMessage: message,
        updatedAt: failedAt,
        cleanupBlockedSince: null,
        cleanupBlockedReason: null,
        cleanupBlockedAlertedAt: null,
      })
      .where(eq(schema.nodes.id, node.id))
      .catch((updateErr) => {
        log.warn('instant_session.node_error_update_failed', {
          nodeId,
          error: errorMessage(updateErr),
        });
      });
    await finalizeWorkspaceLifecycleClosure(env, {
      workspaceIds: [workspaceId],
      userId: input.userId,
      agentSessionStatus: 'failed',
      errorMessage: message,
      nowIso: failedAt,
      reason: 'instant_session_launch_failed',
    }).catch((finalizerErr) => {
      log.warn('instant_session.lifecycle_finalizer_failed', {
        taskId: input.taskId,
        workspaceId,
        nodeId,
        error: errorMessage(finalizerErr),
      });
    });
    await destroyVmAgentContainer(env, containerId).catch((destroyErr) => {
      log.error('instant_session.container_destroy_after_failure_failed', {
        nodeId,
        workspaceId,
        containerId,
        error: errorMessage(destroyErr),
      });
    });
    throw err;
  }
}
