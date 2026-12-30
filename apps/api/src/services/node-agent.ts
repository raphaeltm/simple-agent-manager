// FILE SIZE EXCEPTION: Cross-boundary node-agent request layer marginally over the limit; interactive/background timeout tiers and cf-container interruption classification are one cohesive concern. Split candidate if it grows further. See .claude/rules/18-file-size-limits.md
import {
  type McpServerEntry,
  VM_PROMPT_DELIVERY_PROTOCOL_VERSION,
} from '@simple-agent-manager/shared';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { VmAgentContainerRequestGuard } from '../durable-objects/vm-agent-container';
import {
  getRuntimeRecoveryMessage,
  type RuntimeRecoveryCode,
} from '../durable-objects/vm-agent-container-recovery';
import type { Env } from '../env';
import { expectJsonRecord, maybeJsonRecord } from '../lib/runtime-validation';
import { AppError } from '../middleware/error';
import { buildAcpInteractionRuntimeConfig } from './acp-interaction-runtime-config';
import { ensureInternalRemote } from './artifacts/internal-remote';
import { fetchWithTimeout, getTimeoutMs, IoTimeoutError } from './fetch-timeout';
import { signNodeManagementToken, signWorkspaceConnectionToken } from './jwt';
import {
  getNodeAgentReadyPollIntervalMs,
  getNodeAgentReadyTimeoutMs,
  getNodeBackendBaseUrl,
  waitForNodeAgentReadyWith,
} from './node-agent-readiness';
import { resolveNodeAgentRoute, retargetNodeAgentUrl } from './node-agent-route';
import { nodeDockerModeDispatchRefusal } from './node-docker-mode';
import { recordNodeRoutingMetric } from './telemetry';
import {
  fetchVmAgentContainer,
  fetchVmAgentContainerNoWake,
  getVmAgentContainerConfig,
  markVmAgentContainerActiveWorkEndedBestEffort,
  markVmAgentContainerActiveWorkStarted,
  markVmAgentContainerRequestInterrupted,
} from './vm-agent-container';

const DEFAULT_NODE_AGENT_REQUEST_TIMEOUT_MS = 30_000;
// Background control loops (cron sweeps, reconcilers) must NOT inherit the
// interactive 30s budget above. A healthy node answers a control request in
// milliseconds; 5s of silence means "down" for cleanup purposes. Without this
// tier, an unbounded sweep over unreachable nodes burns 30s per candidate and
// blows the Worker wall-clock budget, aborting the whole cron. See rule 47.
const DEFAULT_NODE_AGENT_BACKGROUND_REQUEST_TIMEOUT_MS = 5_000;
const DEFAULT_CF_CONTAINER_WAKE_TIMEOUT_MS = 120_000;

interface NodeAgentRequestOptions extends RequestInit {
  userId: string;
  workspaceId?: string | null;
  requestTimeoutMs?: number;
  /** Internal authorization checked inside a cf-container DO before cold wake. */
  sourceTaskGuard?: VmAgentContainerRequestGuard;
  /** Caller-side fail-closed check repeated at the physical fetch boundary. */
  beforeExternalMutation?: () => Promise<void>;
  /** Whether a cf-container timeout may initiate normal runtime recovery. */
  recoverContainerOnTimeout?: boolean;
  /** Route an Instant request only to an already-running container. */
  noWakeContainer?: boolean;
  /** The request makes the agent start a container: refuse a node whose Docker mode does not accept work. */
  startsContainer?: boolean;
  /**
   * Report a request that got no HTTP answer as `NodeAgentFetchError`, so callers can tell "the
   * machine could not be reached" from a server fault. Only the request itself is covered, not the
   * token signing before it; a timeout keeps its own `IoTimeoutError`.
   */
  namesTransportFailure?: boolean;
}

interface FetchNodeAgentControls {
  /** Only the authenticated local port-forward adapter may return app redirects. */
  allowApplicationRedirects?: boolean;
  sourceTaskGuard?: VmAgentContainerRequestGuard;
  beforeExternalMutation?: () => Promise<void>;
  recoverContainerOnTimeout?: boolean;
  noWakeContainer?: boolean;
  startsContainer?: boolean;
}

export interface GuardedNodeAgentMutationOptions {
  sourceTaskGuard?: VmAgentContainerRequestGuard;
  beforeExternalMutation?: () => Promise<void>;
}

const RUNTIME_RECOVERY_CODES: ReadonlySet<string> = new Set([
  'RUNTIME_RECOVERING',
  'RUNTIME_REQUEST_INTERRUPTED',
  'RUNTIME_RECOVERY_DEGRADED',
  'RUNTIME_STOPPED',
]);

function isRuntimeRecoveryCode(value: unknown): value is RuntimeRecoveryCode {
  return typeof value === 'string' && RUNTIME_RECOVERY_CODES.has(value);
}

function runtimeRecoveryStatus(code: RuntimeRecoveryCode): number {
  if (code === 'RUNTIME_STOPPED') return 410;
  if (code === 'RUNTIME_RECOVERING') return 503;
  return 409;
}

export class NodeAgentRequestError extends AppError {
  constructor(statusCode: number, code: RuntimeRecoveryCode, message: string, cause?: unknown) {
    super(statusCode, code, message);
    this.name = 'NodeAgentRequestError';
    this.cause = cause;
  }
}

export class NodeAgentHttpError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly responseBody: string
  ) {
    super(`Node Agent request failed: ${statusCode} ${responseBody}`);
    this.name = 'NodeAgentHttpError';
  }
}

export class NodeAgentFetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NodeAgentFetchError';
  }
}

function isNodeAgentTransportError(err: unknown): boolean {
  if (err instanceof TypeError) return true;
  if (!(err instanceof Error)) return false;
  if (err.name === 'AbortError') return true;
  return (
    err.message.includes('Request timed out') ||
    err.message.includes('fetch failed') ||
    err.message.includes('Failed to fetch') ||
    err.message.includes('NetworkError')
  );
}

function requestInitWithoutSignal(options: RequestInit): RequestInit {
  const serializableOptions = { ...options };
  delete serializableOptions.signal;
  return serializableOptions;
}

export { getNodeAgentReadyPollIntervalMs, getNodeAgentReadyTimeoutMs };
export { getCfContainerCreateWorkspaceTimeoutMs } from './cf-container-timeouts';

export function getNodeAgentRequestTimeoutMs(env: {
  NODE_AGENT_REQUEST_TIMEOUT_MS?: string;
}): number {
  return getTimeoutMs(env.NODE_AGENT_REQUEST_TIMEOUT_MS, DEFAULT_NODE_AGENT_REQUEST_TIMEOUT_MS);
}

/**
 * Request timeout for VM-agent calls made from background control loops.
 *
 * Deliberately far shorter than the interactive timeout — see rule 47. Cleanup
 * work only needs to know whether the agent responds promptly; a slow or dead
 * node should be abandoned quickly so the sweep can make progress on the rest of
 * its candidates rather than stalling the entire cron invocation.
 */
export function getNodeAgentBackgroundRequestTimeoutMs(env: {
  NODE_AGENT_BACKGROUND_REQUEST_TIMEOUT_MS?: string;
}): number {
  return getTimeoutMs(
    env.NODE_AGENT_BACKGROUND_REQUEST_TIMEOUT_MS,
    DEFAULT_NODE_AGENT_BACKGROUND_REQUEST_TIMEOUT_MS
  );
}

export function getCfContainerWakeTimeoutMs(env: {
  CF_CONTAINER_WAKE_TIMEOUT_MS?: string;
}): number {
  return getTimeoutMs(env.CF_CONTAINER_WAKE_TIMEOUT_MS, DEFAULT_CF_CONTAINER_WAKE_TIMEOUT_MS);
}

export async function waitForNodeAgentReady(nodeId: string, env: Env): Promise<void> {
  return waitForNodeAgentReadyWith(fetchNodeAgent, nodeId, env);
}

async function readNodeAgentJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch (err) {
    // A deadline while reading the body is still a transport timeout, not invalid JSON.
    if (err instanceof IoTimeoutError) throw err;
    throw new Error(
      err instanceof Error
        ? `Node Agent returned invalid JSON: ${err.message}`
        : 'Node Agent returned invalid JSON'
    );
  }
}

export async function nodeAgentRequest(
  nodeId: string,
  env: Env,
  path: string,
  options: NodeAgentRequestOptions
): Promise<unknown> {
  const {
    userId,
    workspaceId = null,
    requestTimeoutMs: configuredRequestTimeoutMs,
    sourceTaskGuard,
    beforeExternalMutation,
    recoverContainerOnTimeout = true,
    noWakeContainer = false,
    startsContainer = false,
    namesTransportFailure = false,
    ...requestOptions
  } = options;
  const { token } = await signNodeManagementToken(userId, nodeId, workspaceId, env);

  const url = `${getNodeBackendBaseUrl(nodeId, env)}${path}`;
  const headers = new Headers(requestOptions.headers);
  headers.set('Authorization', `Bearer ${token}`);
  headers.set('Content-Type', 'application/json');
  headers.set('X-SAM-Node-Id', nodeId);

  if (workspaceId) {
    headers.set('X-SAM-Workspace-Id', workspaceId);
  } else {
    headers.delete('X-SAM-Workspace-Id');
  }

  const startedAt = Date.now();
  recordNodeRoutingMetric(
    {
      metric: 'node_agent_request',
      nodeId,
      workspaceId,
    },
    env
  );

  const requestTimeoutMs = configuredRequestTimeoutMs ?? getNodeAgentRequestTimeoutMs(env);
  let response: Response;
  try {
    response = await fetchNodeAgent(
      nodeId,
      env,
      url,
      { ...requestOptions, headers },
      requestTimeoutMs,
      {
        sourceTaskGuard,
        beforeExternalMutation,
        recoverContainerOnTimeout,
        noWakeContainer,
        startsContainer,
      }
    );
  } catch (err) {
    if (
      !namesTransportFailure ||
      err instanceof IoTimeoutError ||
      !isNodeAgentTransportError(err)
    ) {
      throw err;
    }
    throw new NodeAgentFetchError(err instanceof Error ? err.message : String(err));
  }

  recordNodeRoutingMetric(
    {
      metric: 'node_agent_response',
      nodeId,
      workspaceId,
      statusCode: response.status,
      durationMs: Date.now() - startedAt,
    },
    env
  );

  if (!response.ok) {
    const body = await response.text().catch(() => '');

    let recoveryPayload: ReturnType<typeof maybeJsonRecord> = null;
    try {
      recoveryPayload = maybeJsonRecord(JSON.parse(body) as unknown);
    } catch {
      // Non-recovery Node Agent responses retain the existing generic handling.
    }
    if (recoveryPayload && isRuntimeRecoveryCode(recoveryPayload.error)) {
      throw new NodeAgentRequestError(
        runtimeRecoveryStatus(recoveryPayload.error),
        recoveryPayload.error,
        getRuntimeRecoveryMessage(recoveryPayload.error)
      );
    }

    // Detect Worker loop-back: when the vm-{nodeId} DNS record is missing,
    // the wildcard DNS record routes the request back to this API Worker,
    // which returns its own 404 format. Provide a clear error instead.
    if (response.status === 404 && body.includes('"Endpoint not found"')) {
      throw new Error(
        `Node Agent unreachable: DNS record for ${nodeId.toLowerCase()}.vm may be missing. ` +
          `The request was routed back to the API Worker instead of the VM.`
      );
    }

    throw new NodeAgentHttpError(response.status, body);
  }

  if (response.status === 204) {
    return undefined;
  }

  return readNodeAgentJson(response);
}

/** A node redirect is a failed control response. Discard its Location and body:
 * Go's mux can echo a query JWT into both before the route consumes it.
 */
function nodeResponse(response: Response, allowApplicationRedirects = false): Response {
  // 304 is cache revalidation, not a followable hop; retain confinement/ETag headers.
  if (
    allowApplicationRedirects ||
    response.status === 304 ||
    response.status < 300 ||
    response.status >= 400
  )
    return response;
  void response.body?.cancel().catch(() => undefined);
  return new Response('Node redirect refused', { status: response.status });
}

export async function fetchNodeAgent(
  nodeId: string,
  env: Env,
  url: string,
  options: RequestInit,
  requestTimeoutMs: number,
  controls: FetchNodeAgentControls = {}
): Promise<Response> {
  // Node URLs come from SAM routing, never a redirect chosen by the node.
  options = { ...options, redirect: 'manual' };
  const {
    sourceTaskGuard,
    beforeExternalMutation,
    recoverContainerOnTimeout = true,
    noWakeContainer = false,
    allowApplicationRedirects = false,
    startsContainer = false,
  } = controls;
  if (!env.DATABASE || typeof env.DATABASE.prepare !== 'function') {
    await beforeExternalMutation?.();
    return nodeResponse(
      await fetchWithTimeout(url, options, requestTimeoutMs),
      allowApplicationRedirects
    );
  }

  const db = drizzle(env.DATABASE, { schema });
  const node = await db
    .select({
      runtime: schema.nodes.runtime,
      transport: schema.nodes.transport,
      dockerMode: schema.nodes.dockerMode,
      dockerModeApplied: schema.nodes.dockerModeApplied,
      dockerModeProblem: schema.nodes.dockerModeProblem,
    })
    .from(schema.nodes)
    .where(eq(schema.nodes.id, nodeId))
    .get();
  // Paths that skip the placement gates (a node turning ready with pending workspaces, a
  // restart, a rebuild) still cannot start a container on a refused Docker daemon.
  if (startsContainer && node) {
    const refusal = nodeDockerModeDispatchRefusal(nodeId, node);
    if (refusal) throw refusal;
  }

  // Same single node read as before; only an installed build transport adds its own lookup.
  const route = await resolveNodeAgentRoute(env, nodeId, node);
  if (route.kind !== 'container') {
    await beforeExternalMutation?.();
    return nodeResponse(
      await fetchWithTimeout(retargetNodeAgentUrl(url, route), options, requestTimeoutMs),
      allowApplicationRedirects
    );
  }

  const config = getVmAgentContainerConfig(env);
  if (!config.enabled) {
    throw new Error('Container workspace runtime is disabled');
  }
  if (!env.VM_AGENT_CONTAINER) {
    throw new Error('VM_AGENT_CONTAINER binding is unavailable');
  }

  const vmAgentPort = config.vmAgentPort;
  const containerUrl = new URL(url);
  containerUrl.protocol = 'http:';
  containerUrl.hostname = 'localhost';
  containerUrl.port = String(vmAgentPort);

  // The loser of this race is not cancelled: the container fetch is a Durable Object RPC, and an
  // AbortSignal passed into it breaks the request (PR #1544; requestInitWithoutSignal strips it).
  // A slow request therefore still finishes in the container. Whether the container is alive is
  // asked separately, in VmAgentContainer.markRequestInterrupted.
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  try {
    await beforeExternalMutation?.();
    const response = await Promise.race([
      noWakeContainer
        ? fetchVmAgentContainerNoWake(
            env,
            nodeId,
            new Request(containerUrl.toString(), requestInitWithoutSignal(options)),
            vmAgentPort
          )
        : fetchVmAgentContainer(
            env,
            nodeId,
            new Request(containerUrl.toString(), requestInitWithoutSignal(options)),
            vmAgentPort,
            sourceTaskGuard
          ),
      new Promise<Response>((_resolve, reject) => {
        timeoutHandle = setTimeout(
          () => reject(new IoTimeoutError(`Request timed out after ${requestTimeoutMs}ms`)),
          requestTimeoutMs
        );
      }),
    ]);
    return nodeResponse(response, allowApplicationRedirects);
  } catch (error) {
    const timedOut = error instanceof Error && error.message.startsWith('Request timed out after ');
    if (!timedOut) throw error;

    // A delete timeout is deliberately ambiguous: the container request keeps
    // running after the caller stops waiting, so starting recovery could revive
    // or rotate the exact runtime that deletion has quarantined as `stopping`.
    if (!recoverContainerOnTimeout) throw error;

    const recovery = await markVmAgentContainerRequestInterrupted(env, nodeId, {
      method: options.method ?? 'GET',
      errorName: 'request_timeout',
    }).catch(() => null);
    if (recovery?.code && recovery.message) {
      throw new NodeAgentRequestError(
        runtimeRecoveryStatus(recovery.code),
        recovery.code,
        getRuntimeRecoveryMessage(recovery.code),
        error
      );
    }
    throw error;
  } finally {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
  }
}

export async function createWorkspaceOnNode(
  nodeId: string,
  env: Env,
  userId: string,
  workspace: {
    workspaceId: string;
    repository: string;
    branch: string;
    /** Existing remote branch used as the clone base when `branch` is new. */
    baseBranch?: string;
    defaultBranch?: string;
    repoProvider?: 'github' | 'artifacts' | 'gitlab';
    cloneUrl?: string | null;
    repositoryHost?: string | null;
    repositoryPath?: string | null;
    callbackToken: string;
    gitUserName?: string | null;
    gitUserEmail?: string | null;
    githubId?: string | null;
    lightweight?: boolean;
    /** Devcontainer config name (subdirectory under .devcontainer/). Undefined = auto-discover. */
    devcontainerConfigName?: string;
    projectId?: string;
    taskId?: string;
    /** The workspace this chat slept in. A person's own machine may still have its files. */
    continuesWorkspaceId?: string;
  },
  options?: {
    /**
     * Override for the request timeout. cf-container creation must pass the
     * create-workspace budget (getCfContainerCreateWorkspaceTimeoutMs) because
     * the vm-agent clones synchronously inside this request; VM-node creation
     * is a fast 202 dispatch ack and keeps the interactive default.
     */
    requestTimeoutMs?: number;
  } & GuardedNodeAgentMutationOptions
): Promise<unknown> {
  const internalGitUrl = await ensureInternalRemote(env, { workspaceId: workspace.workspaceId });
  return nodeAgentRequest(nodeId, env, '/workspaces', {
    method: 'POST',
    startsContainer: true,
    userId,
    workspaceId: workspace.workspaceId,
    body: JSON.stringify({ ...workspace, internalGitUrl }),
    requestTimeoutMs: options?.requestTimeoutMs,
    sourceTaskGuard: options?.sourceTaskGuard,
    beforeExternalMutation: options?.beforeExternalMutation,
  });
}

export async function stopWorkspaceOnNode(
  nodeId: string,
  workspaceId: string,
  env: Env,
  userId: string,
  options?: {
    requestTimeoutMs?: number;
    expectedEvictionGeneration?: string;
  } & GuardedNodeAgentMutationOptions
): Promise<unknown> {
  let expectedEvictionGeneration = options?.expectedEvictionGeneration;
  if (expectedEvictionGeneration === undefined) {
    // Snapshot before network dispatch for older internal callers. This guards
    // in-flight transport delay; callers with an earlier lifecycle claim must
    // pass that claim's generation explicitly, as the Stop route does.
    const workspace = await env.DATABASE.prepare(
      `SELECT w.eviction_generation, n.runtime
      FROM workspaces w JOIN nodes n ON n.id = w.node_id
      WHERE w.id = ? AND w.node_id = ? AND w.user_id = ? AND n.user_id = ?`
    )
      .bind(workspaceId, nodeId, userId, userId)
      .first<{ eviction_generation: string | null; runtime: string | null }>();
    if (!workspace) throw new AppError(409, 'CONFLICT', 'Workspace stop identity changed');
    if (workspace.runtime !== 'cf-container') {
      expectedEvictionGeneration = workspace.eviction_generation ?? '';
    }
  }
  return nodeAgentRequest(nodeId, env, `/workspaces/${workspaceId}/stop`, {
    method: 'POST',
    ...(expectedEvictionGeneration !== undefined
      ? { body: JSON.stringify({ expectedEvictionGeneration }) }
      : {}),
    userId,
    workspaceId,
    requestTimeoutMs: options?.requestTimeoutMs,
    beforeExternalMutation: options?.beforeExternalMutation,
  });
}

export interface WorkspaceReprovisionOptions extends GuardedNodeAgentMutationOptions {
  evictionGeneration?: string;
  expectedEvictionGeneration?: string;
  /**
   * The new runtime's workspace callback token. Restart and rebuild rotate the workspace's
   * credential generation, so the agent must replace the token it holds. A VM agent that
   * predates this field rejects the request with 400 (its decoder disallows unknown fields).
   */
  callbackToken?: string;
}

function workspaceReprovisionBody(options?: WorkspaceReprovisionOptions): { body?: string } {
  if (!options?.evictionGeneration) return {};
  return {
    body: JSON.stringify({
      evictionGeneration: options.evictionGeneration,
      expectedEvictionGeneration: options.expectedEvictionGeneration ?? '',
      ...(options.callbackToken ? { callbackToken: options.callbackToken } : {}),
    }),
  };
}

export async function restartWorkspaceOnNode(
  nodeId: string,
  workspaceId: string,
  env: Env,
  userId: string,
  options?: WorkspaceReprovisionOptions
): Promise<unknown> {
  return nodeAgentRequest(nodeId, env, `/workspaces/${workspaceId}/restart`, {
    method: 'POST',
    startsContainer: true,
    ...workspaceReprovisionBody(options),
    userId,
    workspaceId,
    beforeExternalMutation: options?.beforeExternalMutation,
  });
}

export {
  deleteWorkspaceOnNode,
  type WorkspacePhysicalDeletionIdentity,
} from './node-agent-workspace-deletion';

export async function teardownDeploymentEnvironmentOnNode(
  nodeId: string,
  environmentId: string,
  env: Env,
  userId: string
): Promise<unknown> {
  return nodeAgentRequest(
    nodeId,
    env,
    `/deployment/environments/${encodeURIComponent(environmentId)}/teardown`,
    {
      method: 'POST',
      userId,
    }
  );
}

export async function createAgentSessionOnNode(
  nodeId: string,
  workspaceId: string,
  sessionId: string,
  label: string | null,
  env: Env,
  userId: string,
  chatSessionId?: string | null,
  projectId?: string | null,
  mcpServers?: McpServerConfig[],
  options?: GuardedNodeAgentMutationOptions,
  interactionTaskMode?: string | null
): Promise<unknown> {
  const body: Record<string, unknown> = {
    sessionId,
    label,
    chatSessionId: chatSessionId ?? undefined,
    projectId: projectId ?? undefined,
  };
  const serializedMcpServers = serializeMcpServers(mcpServers);
  if (interactionTaskMode) {
    body.acpInteractions = buildAcpInteractionRuntimeConfig(env, interactionTaskMode);
  }
  if (serializedMcpServers) {
    body.mcpServers = serializedMcpServers;
  }

  return nodeAgentRequest(nodeId, env, `/workspaces/${workspaceId}/agent-sessions`, {
    method: 'POST',
    userId,
    workspaceId,
    sourceTaskGuard: options?.sourceTaskGuard,
    beforeExternalMutation: options?.beforeExternalMutation,
    body: JSON.stringify(body),
  });
}

/**
 * MCP server configuration passed to the VM agent for ACP session injection. The wire contract,
 * including why `name` and `headers` are optional (rule 54), is `McpServerEntrySchema`.
 */
export type McpServerConfig = McpServerEntry;

/**
 * Serializes MCP servers for the vm-agent request body.
 *
 * Single choke point so the create and start paths cannot drift — historically both inlined
 * their own single-element array literal, which is why adding a field here previously meant
 * remembering two places.
 */
function serializeMcpServers(
  mcpServers: McpServerConfig[] | undefined
): McpServerConfig[] | undefined {
  if (!mcpServers || mcpServers.length === 0) {
    return undefined;
  }
  // Optional fields are sent only when set, so a server without them serializes byte-for-byte
  // as it did before they existed.
  return mcpServers.map((server) => ({
    url: server.url,
    token: server.token,
    ...(server.name ? { name: server.name } : {}),
    ...(server.headers?.length ? { headers: server.headers } : {}),
  }));
}

/** Optional overrides for agent model and permission mode, resolved from agent profiles. */
export interface AgentSessionOverrides {
  /** Values were resolved and persisted by the control plane, including absent defaults. */
  settingsResolved?: boolean;
  model?: string | null;
  effort?: string | null;
  permissionMode?: string | null;
  /** OpenCode inference provider ('opencode-zen', 'opencode-go', or 'custom'). */
  opencodeProvider?: string | null;
  /** Base URL for the 'custom' OpenCode provider. */
  opencodeBaseUrl?: string | null;
}

export interface AgentSessionTaskContext {
  /** Identifies an initial Instant launch for scoped startup-failure preservation. */
  freshWorkspace?: boolean;
  projectId: string;
  taskId: string;
  taskMode?: string | null;
}

export async function startAgentSessionOnNode(
  nodeId: string,
  workspaceId: string,
  sessionId: string,
  agentType: string,
  initialPrompt: string,
  env: Env,
  userId: string,
  mcpServers?: McpServerConfig[],
  overrides?: AgentSessionOverrides,
  taskContext?: AgentSessionTaskContext,
  injectedInstructions?: string,
  options?: GuardedNodeAgentMutationOptions,
  acpInteractions?: ReturnType<typeof buildAcpInteractionRuntimeConfig>,
  /**
   * The queued prompt delivery `initialPrompt` is (a wake's fresh start, idea
   * 01MB1T41694KACJRHEJ6ZA4E5B). The VM agent claims it when the fresh agent admits the prompt, after
   * the turn is on record: the delivery runner's own submit is refused `not_ready` before that and is
   * a duplicate after it. Only for agents advertising `queuedPromptStart`.
   */
  queuedPrompt?: { deliveryId: string; messageId: string }
): Promise<unknown> {
  const body: Record<string, unknown> = {
    settingsResolved: overrides?.settingsResolved,
    agentType,
    initialPrompt,
    ...(queuedPrompt
      ? {
          protocolVersion: VM_PROMPT_DELIVERY_PROTOCOL_VERSION,
          deliveryId: queuedPrompt.deliveryId,
          messageId: queuedPrompt.messageId,
          queuedPrompt: true,
        }
      : {}),
    acpInteractions:
      acpInteractions ?? buildAcpInteractionRuntimeConfig(env, taskContext?.taskMode),
  };
  if (injectedInstructions != null && injectedInstructions !== '') {
    // SAM-injected system instructions delivered as a separate origin="system"
    // prompt block (see buildInjectedInstructions). The agent reads it as model
    // input; the UI collapses the mirrored message.
    body.injectedInstructions = injectedInstructions;
  }
  const serializedMcpServers = serializeMcpServers(mcpServers);
  if (serializedMcpServers) {
    body.mcpServers = serializedMcpServers;
  }
  if (overrides?.model != null) {
    body.model = overrides.model;
  }
  if (overrides?.effort != null) {
    body.effort = overrides.effort;
  }
  if (overrides?.permissionMode != null) {
    body.permissionMode = overrides.permissionMode;
  }
  if (overrides?.opencodeProvider != null) {
    body.opencodeProvider = overrides.opencodeProvider;
  }
  if (overrides?.opencodeBaseUrl != null) {
    body.opencodeBaseUrl = overrides.opencodeBaseUrl;
  }
  if (taskContext) {
    body.projectId = taskContext.projectId;
    body.taskId = taskContext.taskId;
    body.freshWorkspace = taskContext.freshWorkspace === true;
    if (taskContext.taskMode != null) {
      body.taskMode = taskContext.taskMode;
    }
  }
  await options?.beforeExternalMutation?.();
  await markVmAgentContainerActiveWorkStarted(env, nodeId, {
    workspaceId,
    agentSessionId: sessionId,
    reason: 'start_agent_session',
  });
  try {
    return await nodeAgentRequest(
      nodeId,
      env,
      `/workspaces/${workspaceId}/agent-sessions/${sessionId}/start`,
      {
        method: 'POST',
        userId,
        workspaceId,
        sourceTaskGuard: options?.sourceTaskGuard,
        beforeExternalMutation: options?.beforeExternalMutation,
        body: JSON.stringify(body),
      }
    );
  } catch (err) {
    await markVmAgentContainerActiveWorkEndedBestEffort(env, nodeId, 'start_agent_session_failed');
    throw err;
  }
}

export async function sendPromptToAgentOnNode(
  nodeId: string,
  workspaceId: string,
  sessionId: string,
  prompt: string,
  env: Env,
  userId: string,
  messageId?: string,
  options?: {
    requestTimeoutMs?: number;
    protocolVersion?: number;
    deliveryId?: string;
    /** SAM's own question, not work on the task: however its turn ends, the task is not failed. */
    housekeeping?: boolean;
    sourceTaskGuard?: VmAgentContainerRequestGuard;
    beforeExternalMutation?: () => Promise<void>;
  }
): Promise<unknown> {
  const body: {
    prompt: string;
    messageId?: string;
    protocolVersion?: number;
    deliveryId?: string;
    housekeeping?: boolean;
  } = { prompt };
  if (messageId) body.messageId = messageId;
  if (options?.protocolVersion !== undefined) body.protocolVersion = options.protocolVersion;
  if (options?.deliveryId) body.deliveryId = options.deliveryId;
  if (options?.housekeeping) body.housekeeping = true;

  await markVmAgentContainerActiveWorkStarted(env, nodeId, {
    workspaceId,
    agentSessionId: sessionId,
    reason: 'send_prompt',
  });
  try {
    return await nodeAgentRequest(
      nodeId,
      env,
      `/workspaces/${workspaceId}/agent-sessions/${sessionId}/prompt`,
      {
        method: 'POST',
        userId,
        workspaceId,
        requestTimeoutMs: options?.requestTimeoutMs,
        sourceTaskGuard: options?.sourceTaskGuard,
        beforeExternalMutation: options?.beforeExternalMutation,
        body: JSON.stringify(body),
      }
    );
  } catch (err) {
    await markVmAgentContainerActiveWorkEndedBestEffort(env, nodeId, 'send_prompt_failed');
    throw err;
  }
}

export type { HibernateCallbackTokenDelivery } from './node-agent-session-snapshots';
export {
  hibernateAgentSessionOnNode,
  restoreAgentSessionOnNode,
} from './node-agent-session-snapshots';

/** How to signal an agent session, and what the signal may do to an Instant container. */
type AgentSessionSignalOptions = Pick<
  NodeAgentRequestOptions,
  'requestTimeoutMs' | 'noWakeContainer' | 'recoverContainerOnTimeout'
>;

/**
 * Cancel a running prompt on an agent session.
 * Returns { success, status } instead of throwing on non-2xx responses,
 * so callers can distinguish 409 (no prompt in flight) from other errors.
 */
export async function cancelAgentSessionOnNode(
  nodeId: string,
  workspaceId: string,
  sessionId: string,
  env: Env,
  userId: string,
  options?: AgentSessionSignalOptions
): Promise<{ success: boolean; status: number }> {
  try {
    await nodeAgentRequest(
      nodeId,
      env,
      `/workspaces/${workspaceId}/agent-sessions/${sessionId}/cancel`,
      {
        method: 'POST',
        userId,
        workspaceId,
        ...options,
      }
    );
    await markVmAgentContainerActiveWorkEndedBestEffort(env, nodeId, 'cancel_agent_session');
    return { success: true, status: 200 };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Extract HTTP status from error message (format: "Node Agent request failed: 409 ...")
    const statusMatch = msg.match(/failed:\s*(\d{3})/);
    const status = statusMatch?.[1] ? parseInt(statusMatch[1], 10) : 500;
    if (status === 409) {
      await markVmAgentContainerActiveWorkEndedBestEffort(
        env,
        nodeId,
        'cancel_agent_session_no_prompt'
      );
    }
    return { success: false, status };
  }
}

export async function stopAgentSessionOnNode(
  nodeId: string,
  workspaceId: string,
  sessionId: string,
  env: Env,
  userId: string,
  options?: AgentSessionSignalOptions
): Promise<unknown> {
  try {
    return await nodeAgentRequest(
      nodeId,
      env,
      `/workspaces/${workspaceId}/agent-sessions/${sessionId}/stop`,
      {
        method: 'POST',
        userId,
        workspaceId,
        ...options,
      }
    );
  } finally {
    await markVmAgentContainerActiveWorkEndedBestEffort(env, nodeId, 'stop_agent_session');
  }
}

export async function suspendAgentSessionOnNode(
  nodeId: string,
  workspaceId: string,
  sessionId: string,
  env: Env,
  userId: string
): Promise<unknown> {
  return nodeAgentRequest(
    nodeId,
    env,
    `/workspaces/${workspaceId}/agent-sessions/${sessionId}/suspend`,
    {
      method: 'POST',
      userId,
      workspaceId,
    }
  );
}

export async function resumeAgentSessionOnNode(
  nodeId: string,
  workspaceId: string,
  sessionId: string,
  env: Env,
  userId: string,
  options?: { restoreAgent?: boolean; worktreePath?: string }
): Promise<unknown> {
  return nodeAgentRequest(
    nodeId,
    env,
    `/workspaces/${workspaceId}/agent-sessions/${sessionId}/resume`,
    {
      method: 'POST',
      body: options?.restoreAgent
        ? JSON.stringify({ restoreAgent: true, worktreePath: options.worktreePath })
        : undefined,
      userId,
      workspaceId,
    }
  );
}

export async function listAgentSessionsOnNode(
  nodeId: string,
  workspaceId: string,
  env: Env,
  userId: string,
  options?: { requestTimeoutMs?: number }
): Promise<unknown> {
  return nodeAgentRequest(nodeId, env, `/workspaces/${workspaceId}/agent-sessions`, {
    method: 'GET',
    userId,
    workspaceId,
    requestTimeoutMs: options?.requestTimeoutMs,
  });
}

export async function listNodeEventsOnNode(
  nodeId: string,
  env: Env,
  userId: string,
  limit = 100
): Promise<{ events: unknown[]; nextCursor?: string | null }> {
  const payload = expectJsonRecord(
    await nodeAgentRequest(nodeId, env, `/events?limit=${limit}`, {
      method: 'GET',
      userId,
    }),
    'node-agent.events'
  );
  if (!Array.isArray(payload.events)) {
    throw new Error('Node Agent events response missing events array');
  }
  return {
    events: payload.events,
    nextCursor: typeof payload.nextCursor === 'string' ? payload.nextCursor : null,
  };
}

/**
 * Raw binary proxy to a VM agent endpoint.
 * Returns the raw Response (not parsed as JSON) so callers can stream the body.
 * Used for downloading SQLite database files (events, metrics).
 */
export async function nodeAgentRawRequest(
  nodeId: string,
  env: Env,
  path: string,
  userId: string
): Promise<Response> {
  const { token } = await signNodeManagementToken(userId, nodeId, null, env);
  const url = `${getNodeBackendBaseUrl(nodeId, env)}${path}`;
  const headers = new Headers();
  headers.set('Authorization', `Bearer ${token}`);
  headers.set('X-SAM-Node-Id', nodeId);

  const DEFAULT_EXPORT_TIMEOUT_MS = 60_000;
  const timeoutMs = getTimeoutMs(env.NODE_AGENT_REQUEST_TIMEOUT_MS, DEFAULT_EXPORT_TIMEOUT_MS);
  return fetchNodeAgent(nodeId, env, url, { method: 'GET', headers }, timeoutMs);
}

export async function getWorkspacePortsOnNode(
  nodeId: string,
  workspaceId: string,
  env: Env,
  userId: string
): Promise<unknown> {
  // The VM agent ports endpoint is workspace-scoped and uses the same
  // workspace-terminal audience accepted by browser/direct workspace calls.
  // A node-management token fails requireWorkspaceRequestAuth().
  const { token } = await signWorkspaceConnectionToken(userId, workspaceId, env);
  const url = `${getNodeBackendBaseUrl(nodeId, env)}/workspaces/${workspaceId}/ports`;
  const headers = new Headers();
  headers.set('Authorization', `Bearer ${token}`);
  headers.set('X-SAM-Node-Id', nodeId);
  headers.set('X-SAM-Workspace-Id', workspaceId);

  const startedAt = Date.now();
  recordNodeRoutingMetric(
    {
      metric: 'node_agent_request',
      nodeId,
      workspaceId,
    },
    env
  );

  const requestTimeoutMs = getTimeoutMs(
    env.NODE_AGENT_REQUEST_TIMEOUT_MS,
    DEFAULT_NODE_AGENT_REQUEST_TIMEOUT_MS
  );
  let response: Response;
  try {
    response = await fetchNodeAgent(
      nodeId,
      env,
      url,
      {
        method: 'GET',
        headers,
      },
      requestTimeoutMs
    );
  } catch (err) {
    if (!isNodeAgentTransportError(err)) throw err;
    throw new NodeAgentFetchError(err instanceof Error ? err.message : String(err));
  }

  recordNodeRoutingMetric(
    {
      metric: 'node_agent_response',
      nodeId,
      workspaceId,
      statusCode: response.status,
      durationMs: Date.now() - startedAt,
    },
    env
  );

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new NodeAgentHttpError(response.status, body);
  }

  try {
    return await response.json();
  } catch (err) {
    throw new Error(
      err instanceof Error
        ? `Node Agent returned invalid JSON: ${err.message}`
        : 'Node Agent returned invalid JSON'
    );
  }
}

export async function rebuildWorkspaceOnNode(
  nodeId: string,
  workspaceId: string,
  env: Env,
  userId: string,
  options?: WorkspaceReprovisionOptions
): Promise<unknown> {
  return nodeAgentRequest(nodeId, env, `/workspaces/${workspaceId}/rebuild`, {
    method: 'POST',
    startsContainer: true,
    ...workspaceReprovisionBody(options),
    userId,
    workspaceId,
    beforeExternalMutation: options?.beforeExternalMutation,
  });
}
