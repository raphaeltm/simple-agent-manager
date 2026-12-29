import { recordWorkStartIdeaLink } from '@simple-agent-manager/operations';
import type { AgentProfileRuntime, TaskAttachment, TaskMode } from '@simple-agent-manager/shared';
import {
  CHAT_CONTEXT_SUMMARY_SOURCE,
  DEFAULT_TASK_TITLE_MAX_LENGTH,
  taskExecutionStep,
} from '@simple-agent-manager/shared';
import { and, eq, inArray } from 'drizzle-orm';
import { type drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { ulid } from '../lib/ulid';
import { operationDeps } from '../operation-ports';
import { startSamAwareAgentSession } from './agent-session-bootstrap';
import { explicitRuntimeAdapterSnapshot } from './canonical-vm-allocation';
import { capacityPlacementSnapshotDbValues } from './capacity-placement-snapshot';
import { keepChatAttachments } from './chat-attachments';
import { resolveInstantSamToolsLocalAddress } from './instant-sam-tools-local-address';
import { signCurrentNodeCallbackToken, signCurrentWorkspaceCallbackToken } from './jwt';
import {
  type AgentSessionOverrides,
  createWorkspaceOnNode,
  getCfContainerCreateWorkspaceTimeoutMs,
  waitForNodeAgentReady,
} from './node-agent';
import { createNodeRecord } from './nodes';
import * as projectDataService from './project-data';
import { transferInitialPromptAttachments } from './prompt-attachments';
import { transitionTaskToTerminal } from './task-terminal-transition';
import { truncateTitle } from './task-title';
import {
  destroyVmAgentContainer,
  getVmAgentContainer,
  getVmAgentContainerConfig,
  launchVmAgentContainer,
  requireVmAgentContainer,
  runContainerPhase,
} from './vm-agent-container';
import { ensureWorkspaceBranchOnRemote, logWorkspaceBranchResult } from './workspace-branch';
import { resolveWorkspaceGitSource } from './workspace-git-source';
import { finalizeWorkspaceLifecycleClosure } from './workspace-lifecycle-finalizer';

type Db = ReturnType<typeof drizzle<typeof schema>>;

export interface LaunchInstantSessionInput {
  taskId: string;
  /** Session identity the task row already carries; omitted, the session gets a new one. */
  chatSessionId?: string | null;
  /** Server-reserved message identity for an accepted SAM dispatch. */
  initialMessageId?: string;
  /** Server-only admission fence, rechecked before allocation and physical launch. */
  assertLaunchAllowed?: () => Promise<void>;
  project: schema.Project;
  userId: string;
  initialPrompt: string;
  historicalContext?: string | null;
  displayMessage?: string | null;
  contextSummary?: string | null;
  agentType: string;
  agentProfileId?: string | null;
  skillId?: string | null;
  branch?: string | null;
  workspaceName?: string | null;
  taskMode?: TaskMode;
  attachments?: TaskAttachment[];
  overrides?: AgentSessionOverrides;
  /**
   * An already-validated open idea this session starts from. `acceptInstantSession`
   * records the session → idea link before it returns, which is before
   * `continueInstantSessionLaunch` gives the agent its first prompt. A failure here
   * fails acceptance: an unlinked chat working on an idea is invisible afterwards.
   */
  sourceIdeaId?: string | null;
}

export interface LaunchInstantSessionResult {
  taskId: string;
  runtime: AgentProfileRuntime;
  nodeId: string;
  workspaceId: string;
  projectId: string;
  chatSessionId: string;
  agentSessionId: string;
  acpSessionId: string;
  agentType: string;
  containerId: string;
  processId: string;
  workspaceUrl: string;
  timings: {
    totalDurationMs: number;
    preContainerDurationMs: number;
    containerLaunchDurationMs: number;
    /** @deprecated backward-compat alias for totalDurationMs; prefer totalDurationMs. */
    setupDurationMs: number;
    /** @deprecated backward-compat alias for containerLaunchDurationMs; prefer containerLaunchDurationMs. */
    installDurationMs: number;
    agentReadyDurationMs: number;
    workspaceCreateDurationMs: number;
    acpSessionCreateDurationMs: number;
    acpSessionStartDurationMs: number;
  };
}

export interface AcceptedInstantSession {
  taskId: string;
  runtime: AgentProfileRuntime;
  nodeId: string;
  workspaceId: string;
  projectId: string;
  chatSessionId: string;
  agentType: string;
  containerId: string;
  workspaceUrl: string;
  branch: string;
  workspaceName: string;
  workspaceDir: string;
  nodeCallbackToken: string;
  startedAt: number;
  gitSource: Awaited<ReturnType<typeof resolveWorkspaceGitSource>>;
}

function normalizeWorkspaceName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-');
}

function stripGitSuffix(value: string): string {
  return value.toLowerCase().endsWith('.git') ? value.slice(0, -4) : value;
}

function isRepositoryDirectoryChar(char: string): boolean {
  return /^[a-zA-Z0-9._-]$/.test(char);
}

function trimDashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === '-') start += 1;
  while (end > start && value[end - 1] === '-') end -= 1;
  return value.slice(start, end);
}

function toSafeRepositoryDirectoryName(value: string): string {
  return trimDashes(
    [...value].map((char) => (isRepositoryDirectoryChar(char) ? char : '-')).join('')
  );
}

function lastNonEmptyPathSegment(value: string): string {
  const parts = value.split('/');
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const segment = parts[index];
    if (segment) {
      return segment;
    }
  }
  return '';
}

function getWorkspaceName(input: LaunchInstantSessionInput): string {
  const requested = input.workspaceName?.trim();
  if (requested) return requested;
  const source = input.displayMessage?.trim() || input.initialPrompt;
  return truncateTitle(source, DEFAULT_TASK_TITLE_MAX_LENGTH) || 'Instant Chat';
}

function repositoryDirectoryName(repository: string): string {
  let repo = repository.trim();
  if (!repo) return 'workspace';

  if (repo.includes('://')) {
    try {
      repo = new URL(repo).pathname;
    } catch {
      // Fall back to path splitting below.
    }
  }

  const rawName = stripGitSuffix(repo ? lastNonEmptyPathSegment(repo) : '').trim();
  const safeName = toSafeRepositoryDirectoryName(rawName);
  return safeName || 'workspace';
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 1 && value[end - 1] === '/') end -= 1;
  return value.slice(0, end);
}

function containerWorkspaceBaseDir(env: Env): string {
  const configured = stripTrailingSlashes(
    (env.CF_CONTAINER_WORKSPACE_BASE_DIR || env.SANDBOX_WORKSPACE_BASE_DIR)?.trim() ?? ''
  );
  return configured || '/workspaces';
}

function containerWorkspaceDir(env: Env, repository: string): string {
  const baseDir = containerWorkspaceBaseDir(env);
  const repoDir = repositoryDirectoryName(repository);
  return baseDir === '/' ? `/${repoDir}` : `${baseDir}/${repoDir}`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function launchInstantSession(
  db: Db,
  env: Env,
  input: LaunchInstantSessionInput
): Promise<LaunchInstantSessionResult> {
  const accepted = await acceptInstantSession(db, env, input);
  return continueInstantSessionLaunch(db, env, input, accepted);
}

/**
 * Thrown when the checkout branch is confirmed absent from the remote and could
 * not be created. Provisioning stops here rather than launching a container that
 * is certain to fail its clone.
 */
export class InstantBranchUnavailableError extends Error {
  constructor(
    readonly branch: string,
    readonly reason: string
  ) {
    super(
      // JSON-quote the branch: it can be a caller-supplied string, and this
      // message reaches logs and MCP responses, so control characters must not
      // pass through raw.
      `Branch ${JSON.stringify(branch)} does not exist on the remote and could not be created: ` +
        `${reason}. Push the branch, or dispatch without an explicit branch to work on a new one.`
    );
    this.name = 'InstantBranchUnavailableError';
  }
}

async function ensureInstantCheckoutBranch(
  env: Env,
  input: LaunchInstantSessionInput,
  branch: string,
  defaultBranch: string
): Promise<void> {
  const result = await ensureWorkspaceBranchOnRemote(env, {
    projectId: input.project.id,
    repository: input.project.repository,
    repoProvider: input.project.repoProvider,
    installationId: input.project.installationId,
    userId: input.userId,
    branch,
    baseBranch: defaultBranch,
    ...(input.assertLaunchAllowed ? { beforeRemoteWrite: input.assertLaunchAllowed } : {}),
  });

  logWorkspaceBranchResult('instant_session.ensure_branch', result, {
    taskId: input.taskId,
    projectId: input.project.id,
    branch,
    defaultBranch,
  });

  // Only `missing` is positive evidence that the clone will fail. `unknown` and
  // `skipped` mean the check could not run, so we must not convert launches that
  // work today into hard failures.
  if (result.status === 'missing') {
    throw new InstantBranchUnavailableError(branch, result.reason);
  }
}

export async function acceptInstantSession(
  db: Db,
  env: Env,
  input: LaunchInstantSessionInput
): Promise<AcceptedInstantSession> {
  requireVmAgentContainer(env);

  const startedAt = Date.now();
  const defaultBranch = input.project.defaultBranch || 'main';
  const branch = input.branch?.trim() || defaultBranch;
  const workspaceName = getWorkspaceName(input);

  // The standalone agent clones with a bare `git clone --branch <branch>` and
  // has no base-branch fallback, so a branch that is not on the remote is a
  // guaranteed exit-128 failure — after a container has already been allocated.
  // MCP dispatch hands us a freshly generated `sam/<slug>-<suffix>` output
  // branch, which by definition has never been pushed. Create it up front (the
  // same guard the VM runtime has had since 2026-06-02) so the clone, the
  // snapshot-restore re-clone, and the eventual push all resolve the same ref.
  await ensureInstantCheckoutBranch(env, input, branch, defaultBranch);

  const gitSource = await resolveWorkspaceGitSource(db, input.project);
  const capacityPlacementSnapshot = explicitRuntimeAdapterSnapshot({
    runtime: 'cf-container',
    workloadRole: 'workspace',
    providerInstanceType: 'cf-container',
  });

  await input.assertLaunchAllowed?.();
  const node = await createNodeRecord(env, {
    userId: input.userId,
    credentialAttributionUserId: input.userId,
    credentialAttributionSource: 'platform',
    name: `${workspaceName} Node`,
    vmSize: 'standard-1',
    vmLocation: 'cf-container',
    cloudProvider: 'cloudflare',
    providerInstanceType: 'cf-container',
    heartbeatStaleAfterSeconds: env.NODE_HEARTBEAT_STALE_SECONDS
      ? Number.parseInt(env.NODE_HEARTBEAT_STALE_SECONDS, 10)
      : 180,
    runtime: 'cf-container',
    capacityPlacementSnapshot,
  });

  const nodeId = node.id;
  const workspaceId = ulid();
  const now = new Date().toISOString();
  await db.insert(schema.workspaces).values({
    id: workspaceId,
    nodeId,
    projectId: input.project.id,
    userId: input.userId,
    installationId: input.project.installationId ?? undefined,
    name: workspaceName,
    displayName: workspaceName,
    normalizedDisplayName: normalizeWorkspaceName(workspaceName),
    repository: input.project.repository,
    branch,
    status: 'creating',
    vmSize: 'standard-1',
    vmLocation: 'cf-container',
    ...capacityPlacementSnapshotDbValues(capacityPlacementSnapshot),
    workspaceProfile: 'lightweight',
    agentProfileHint: input.agentProfileId ?? null,
    creatingStartedAt: now,
    createdAt: now,
    updatedAt: now,
  });

  const chatSessionId = await projectDataService.createSession(
    env,
    input.project.id,
    workspaceId,
    workspaceName,
    input.taskId,
    input.userId,
    input.chatSessionId ?? null
  );
  await db
    .update(schema.tasks)
    .set({ chatSessionId, workspaceId, autoProvisionedNodeId: nodeId, updatedAt: now })
    .where(eq(schema.tasks.id, input.taskId));
  if (input.contextSummary) {
    await projectDataService.persistMessage(
      env,
      input.project.id,
      chatSessionId,
      'system',
      input.contextSummary,
      { source: CHAT_CONTEXT_SUMMARY_SOURCE }
    );
  }
  // Kept for the life of the chat so the person can open them again, and before the message
  // exists so a card never reads a file that is not there yet. It never throws.
  await keepChatAttachments(env, {
    projectId: input.project.id,
    sessionId: chatSessionId,
    uploaderUserId: input.userId,
    attachments: input.attachments ?? [],
  });
  await projectDataService.persistMessage(
    env,
    input.project.id,
    chatSessionId,
    'user',
    input.displayMessage ?? input.initialPrompt,
    // The chat shows a card for each file from this, as it does for a follow-up's.
    input.attachments?.length ? { attachments: input.attachments } : null,
    ...(input.initialMessageId ? ([input.initialMessageId] as const) : ([] as const))
  );
  await db
    .update(schema.workspaces)
    .set({ chatSessionId, updatedAt: now })
    .where(eq(schema.workspaces.id, workspaceId));

  if (input.sourceIdeaId) {
    try {
      await recordWorkStartIdeaLink(operationDeps(env), input.project.id, {
        ideaId: input.sourceIdeaId,
        sessionId: chatSessionId,
        taskMode: input.taskMode ?? 'conversation',
      });
    } catch (error) {
      // Both callers mark the task failed when acceptance throws, and
      // `continueInstantSessionLaunch` never runs afterwards — so the chat session created a
      // few lines above would stay active with no agent that could ever attach to it. The VM
      // branch of `submitTaskImplementation` stops its session on the same failure; stopping
      // this one keeps the two runtimes alike rather than leaving a live, empty conversation.
      // Best-effort on purpose: the original failure is what the caller must see.
      await projectDataService.stopSession(env, input.project.id, chatSessionId).catch((e) => {
        log.error('instant_session.orphaned_session_stop_failed', {
          projectId: input.project.id,
          taskId: input.taskId,
          sessionId: chatSessionId,
          error: String(e),
        });
      });
      throw error;
    }
  }

  const containerId = node.id.toLowerCase();
  const nodeCallbackToken = await signCurrentNodeCallbackToken(node.id, env);
  const workspaceDir = containerWorkspaceDir(env, input.project.repository);

  return {
    taskId: input.taskId,
    runtime: 'cf-container',
    nodeId,
    workspaceId,
    projectId: input.project.id,
    chatSessionId,
    agentType: input.agentType,
    containerId,
    workspaceUrl: `https://ws-${workspaceId.toLowerCase()}.${env.BASE_DOMAIN}`,
    branch,
    workspaceName,
    workspaceDir,
    nodeCallbackToken,
    startedAt,
    gitSource,
  };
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
