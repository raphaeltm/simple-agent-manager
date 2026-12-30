// FILE SIZE EXCEPTION: Durable Object recovery state machine — method groups are already extracted into vm-agent-container-{recovery,recovery-failure,runtime,lifecycle,active-work}.ts; the remaining class body is the interlocking mutex-guarded lifecycle critical sections (rule 45), which must stay reviewable as one unit. See .claude/rules/18-file-size-limits.md
import { Container, switchPort } from '@cloudflare/containers';
import { and, eq } from 'drizzle-orm';

import type { Env } from '../env';
import { log } from '../lib/logger';
import { parsePositiveInt } from '../lib/route-helpers';
import { maybeJsonRecord } from '../lib/runtime-validation';
import { resolveAdminSetting } from '../services/admin-settings-resolution';
import {
  DEFAULT_CF_CONTAINER_SLEEP_AFTER,
  DEFAULT_CF_CONTAINER_UNLOAD_DELAY_MS,
  getCfContainerCreateWorkspaceTimeoutMs,
} from '../services/cf-container-timeouts';
import { commitContainerWakeFromSleep } from '../services/container-wake-commit';
import { loadInstantRestoreWorkspace } from '../services/instant-restore-workspace';
import {
  capabilityAdvertisesSamToolsLocalAddress,
  isInstantSamToolsLocalAddressSwitchEnabled,
} from '../services/instant-sam-tools-local-address';
import {
  instantFailedRestoreStart,
  instantRecoveryPointStart,
  instantStartWithQueuedPrompt,
  instantTranscriptFallbackStart,
} from '../services/instant-transcript-fallback';
import { signCallbackToken, signNodeCallbackToken, signNodeManagementToken } from '../services/jwt';
import { getNodeAgentBackgroundRequestTimeoutMs } from '../services/node-agent';
import {
  findSessionRecoverySourceTaskGuardRefusal,
  SessionRecoveryAuthorityRevokedError,
  type SessionRecoverySourceTaskGuard,
} from '../services/session-recovery-authority';
import { prepareSessionRestoreMcp } from '../services/session-restore-mcp';
import { assertSessionRuntimeContractCapability } from '../services/session-runtime-contract';
import { signalSessionWakeReadyBestEffort } from '../services/session-wake-ready';
import {
  DEFAULT_CF_CONTAINER_VM_AGENT_PORT,
  resolveVmAgentContainerPort,
} from '../services/vm-agent-container-port';
import {
  ACTIVE_WORK_KEY,
  type ActiveWorkRuntime,
  type ActiveWorkState,
  endActiveWork,
  renewActiveWork,
  startActiveWork,
} from './vm-agent-container-active-work';
import { loadLiveAgentResumeAuthority } from './vm-agent-container-agent-resume';
import { startWithBootstrapRetry } from './vm-agent-container-bootstrap';
import { vmAgentAnswers } from './vm-agent-container-health';
import {
  inspectStoredVmAgentContainerLifecycle,
  type VmAgentContainerLifecycleInspection,
  type VmAgentContainerLifecycleStatus,
} from './vm-agent-container-lifecycle';
import {
  inactiveAgentResumeFailure,
  inspectObservedRuntimeAgent,
  reconcileObservedRuntimeAgent,
  stoppedRecoveryResult,
} from './vm-agent-container-live-resume';
import {
  loadRuntimeRecoveryContext,
  persistRuntimeRecovered,
  persistRuntimeRecovering,
  RUNTIME_RECOVERING_MESSAGE,
  RUNTIME_RECOVERY_DEGRADED_MESSAGE,
  RUNTIME_REQUEST_INTERRUPTED_MESSAGE,
  RUNTIME_STOPPED_MESSAGE,
  type RuntimeRecoveryCause,
  type RuntimeRecoveryCode,
  type RuntimeRecoveryState,
  type RuntimeRecoveryTarget,
  type RuntimeRecoveryTrigger,
  toRuntimeRecoveryTarget,
} from './vm-agent-container-recovery';
import { persistRuntimeRecoveryFailed } from './vm-agent-container-recovery-failure';
import {
  interruptedRuntimeRequestResponse as interruptedRequestResponse,
  isMissingSessionHostResponse,
  isMutatingRuntimeRequest as isMutatingRequest,
  persistRuntimeEnded,
  persistRuntimeSleeping,
  persistRuntimeSleepingAfterRevokedWake,
  resolveRuntimeSettings,
  runtimeRecoveryResponse as recoveryResponse,
  runtimeResultResponse as resultResponse,
} from './vm-agent-container-runtime';
import {
  handleSamToolsOutboundForContainer,
  hasSamToolsAuth,
  recordSamToolsAuth,
  resetSamToolsAuth,
  SAM_TOOLS_AUTH_KEY,
  samToolsLoopbackFrom,
} from './vm-agent-container-sam-tools-forward';
import {
  assertStartupSleepAdmission,
  type StartupSleepStopInput,
  stopContainerForStartupSleep,
  verifyStartupSleepMutationFence,
} from './vm-agent-container-startup-sleep';

export { DEFAULT_CF_CONTAINER_SLEEP_AFTER };
export const DEFAULT_CF_CONTAINER_PORT_READY_TIMEOUT_MS = 30_000;
export const DEFAULT_CF_CONTAINER_ACTIVE_WORK_MAX_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_CF_CONTAINER_KEEPALIVE_RENEW_INTERVAL_MS = 5 * 60 * 1000;
export const DEFAULT_CF_CONTAINER_RECOVERY_MAX_ATTEMPTS = 2;
export const DEFAULT_CF_CONTAINER_HARNESS_LEASE_CHECK_TIMEOUT_MS = 5_000;
export interface VmAgentContainerLaunchConfig {
  nodeId: string;
  workspaceId: string;
  projectId: string;
  chatSessionId: string;
  repository: string;
  branch: string;
  workspaceDir: string;
  controlPlaneUrl: string;
  vmAgentPort: number;
}
export interface VmAgentContainerLaunchSecrets {
  nodeCallbackToken: string;
}

export interface VmAgentContainerRecoveryResult {
  ok: boolean;
  status: 'running' | 'recovering' | 'degraded' | 'stopped';
  code?: RuntimeRecoveryCode;
  message?: string;
}
export type VmAgentContainerRequestGuard = SessionRecoverySourceTaskGuard;
type LifecycleStatus = VmAgentContainerLifecycleStatus;

const RECOVERY_STATE_KEY = 'runtimeRecovery';
const SOURCE_TASK_WAKE_GUARD_KEY = 'sourceTaskWakeGuard';
const KEEPALIVE_CALLBACK = 'renewActiveWorkKeepalive';
function sameSourceTaskGuard(
  left: VmAgentContainerRequestGuard | undefined,
  right: VmAgentContainerRequestGuard | undefined
): boolean {
  return Boolean(
    left &&
    right &&
    left.taskId === right.taskId &&
    left.projectId === right.projectId &&
    left.chatSessionId === right.chatSessionId &&
    (left.requiredProjectMemberId ?? null) === (right.requiredProjectMemberId ?? null) &&
    (left.projectEventWake?.batchId ?? null) === (right.projectEventWake?.batchId ?? null) &&
    (left.projectEventWake?.subscriptionId ?? null) ===
      (right.projectEventWake?.subscriptionId ?? null)
  );
}

function revokedSourceTaskResponse(): Response {
  return Response.json(
    {
      error: 'SOURCE_TASK_NOT_WAKEABLE',
      message: 'The source task no longer authorizes this runtime request.',
    },
    { status: 409 }
  );
}

export class VmAgentContainer extends Container<Env> {
  defaultPort = DEFAULT_CF_CONTAINER_VM_AGENT_PORT;
  requiredPorts = [DEFAULT_CF_CONTAINER_VM_AGENT_PORT];
  sleepAfter = DEFAULT_CF_CONTAINER_SLEEP_AFTER;
  enableInternet = true;

  private wakeChain: Promise<unknown> = Promise.resolve();
  private lifecycleChain: Promise<unknown> = Promise.resolve();
  private guardedSdkStart = false;
  /** Set while a wake starts its container. An explicit stop or delete ends that start. */
  private wakeStart: AbortController | null = null;
  /** Set while the end of the container is stored after a stop or delete. */
  private storingEnd: Promise<void> | null = null;
  /** The alarm that runs now, or the last one. */
  private latestAlarm: Promise<void> = Promise.resolve();
  /**
   * An unload failed, for example because the end could not be stored; the alarm that stores it
   * unloads then. Memory is enough: only an object that stays loaded needs that, and it keeps this.
   */
  private unloadFailed = false;

  constructor(ctx: DurableObjectState<Record<string, never>>, env: Env) {
    super(ctx, env);
    this.defaultPort = resolveVmAgentContainerPort(env);
    this.requiredPorts = [this.defaultPort];
    this.sleepAfter =
      env.CF_CONTAINER_SLEEP_AFTER || env.SANDBOX_SLEEP_AFTER || DEFAULT_CF_CONTAINER_SLEEP_AFTER;
  }

  async launch(
    config: VmAgentContainerLaunchConfig,
    secrets: VmAgentContainerLaunchSecrets
  ): Promise<void> {
    await assertStartupSleepAdmission(this.ctx.storage);
    await this.withLifecycleLock(async () => {
      await assertStartupSleepAdmission(this.ctx.storage);
      await this.ctx.storage.put('launchConfig', config);
      await this.ctx.storage.put('lifecycleStatus', 'launching' satisfies LifecycleStatus);
      await this.ctx.storage.delete(ACTIVE_WORK_KEY);
      await this.ctx.storage.delete(RECOVERY_STATE_KEY);
      await this.ctx.storage.delete(SOURCE_TASK_WAKE_GUARD_KEY);
      await this.ctx.storage.delete(SAM_TOOLS_AUTH_KEY);
      await this.clearKeepaliveSchedule();

      try {
        await this.startRuntime(config, secrets);
        await this.ctx.storage.put('lifecycleStatus', 'running' satisfies LifecycleStatus);
      } catch (error) {
        await this.ctx.storage.put('lifecycleStatus', 'error' satisfies LifecycleStatus);
        throw error;
      }
    });
  }

  async proxyHttp(request: Request, port?: number): Promise<Response> {
    return this.proxyHttpAuthorized(request, port);
  }

  /** Forward only to an already-running runtime; never wake or start recovery. */
  async proxyHttpNoWake(request: Request, port?: number): Promise<Response> {
    const status = await this.ctx.storage.get<LifecycleStatus>('lifecycleStatus');
    if (status !== 'running') {
      return recoveryResponse('RUNTIME_STOPPED', RUNTIME_STOPPED_MESSAGE, 410);
    }
    const container = this.ctx.container;
    if (!container?.running) {
      return recoveryResponse('RUNTIME_STOPPED', RUNTIME_STOPPED_MESSAGE, 410);
    }
    try {
      // Container.containerFetch() is intentionally forbidden here: the pinned
      // SDK starts compute when either the real runtime is stopped or its own
      // persisted health state is stale. The direct port primitive never starts
      // a container; if stop/crash wins after the running check, fetch rejects.
      const tcpPort = container.getTcpPort(port ?? this.defaultPort);
      const containerUrl = request.url.replace('https:', 'http:');
      return await tcpPort.fetch(containerUrl, request);
    } catch {
      return interruptedRequestResponse(request);
    }
  }

  private async proxyHttpAuthorized(
    request: Request,
    port?: number,
    sourceTaskGuard?: VmAgentContainerRequestGuard
  ): Promise<Response> {
    let ready: VmAgentContainerRecoveryResult;
    try {
      ready = await this.prepareForRequest(sourceTaskGuard);
    } catch (error) {
      if (error instanceof SessionRecoveryAuthorityRevokedError) {
        if (sourceTaskGuard) await this.abortRevokedSourceTaskWake(sourceTaskGuard);
        return revokedSourceTaskResponse();
      }
      throw error;
    }
    if (!ready.ok) {
      await this.clearSourceTaskWakeGuard(sourceTaskGuard);
      return resultResponse(ready);
    }

    const state = await this.getState();
    if (state.status === 'stopped' || state.status === 'stopped_with_code') {
      const recovery = await this.beginUnexpectedRecovery({
        trigger: 'request',
        cause: { kind: 'transport_interrupted', errorName: 'container_stopped' },
        promptDisposition: isMutatingRequest(request) ? 'manual_retry' : 'none',
      });
      if (!recovery) {
        await this.clearSourceTaskWakeGuard(sourceTaskGuard);
        return recoveryResponse('RUNTIME_STOPPED', RUNTIME_STOPPED_MESSAGE, 410);
      }
      await this.clearSourceTaskWakeGuard(sourceTaskGuard);
      return interruptedRequestResponse(request);
    }

    try {
      // prepareForRequest may include a long restore. Revalidate again at the
      // actual prompt/request boundary before bytes reach the runtime.
      await this.assertSourceTaskGuard(sourceTaskGuard);
      const response = await this.containerFetch(request, port ?? this.defaultPort);
      if (await isMissingSessionHostResponse(response)) {
        await this.beginUnexpectedRecovery({
          trigger: 'request',
          cause: { kind: 'missing_session_host', httpStatus: response.status },
          promptDisposition: isMutatingRequest(request) ? 'manual_retry' : 'none',
        });
        return interruptedRequestResponse(request);
      }
      return response;
    } catch (error) {
      if (error instanceof SessionRecoveryAuthorityRevokedError) {
        if (sourceTaskGuard) await this.abortRevokedSourceTaskWake(sourceTaskGuard);
        return revokedSourceTaskResponse();
      }
      await this.beginUnexpectedRecovery({
        trigger: 'request',
        cause: {
          kind: 'transport_interrupted',
          errorName: error instanceof Error ? error.name : 'unknown',
        },
        promptDisposition: isMutatingRequest(request) ? 'manual_retry' : 'none',
      });
      return interruptedRequestResponse(request);
    } finally {
      await this.clearSourceTaskWakeGuard(sourceTaskGuard);
    }
  }

  async proxyHttpGuarded(
    request: Request,
    port: number | undefined,
    sourceTaskGuard: VmAgentContainerRequestGuard
  ): Promise<Response> {
    // This check intentionally lives inside the container DO immediately
    // before proxyHttp() reaches prepareForRequest()/ensureAwake(). A caller-
    // side check alone leaves a network-RPC window where a terminal parent can
    // still cold-start compute.
    const site = 'vm_agent_container.proxy_http_guarded';
    if (await findSessionRecoverySourceTaskGuardRefusal(this.env, sourceTaskGuard, site)) {
      await this.abortRevokedSourceTaskWake(sourceTaskGuard);
      return revokedSourceTaskResponse();
    }
    return this.proxyHttpAuthorized(request, port, sourceTaskGuard);
  }

  override async fetch(request: Request): Promise<Response> {
    const ready = await this.prepareForRequest();
    if (!ready.ok) return resultResponse(ready);

    const state = await this.getState();
    if (state.status === 'stopped' || state.status === 'stopped_with_code') {
      await this.beginUnexpectedRecovery({
        trigger: 'request',
        cause: { kind: 'transport_interrupted', errorName: 'container_stopped' },
        promptDisposition: 'none',
      });
      return recoveryResponse('RUNTIME_RECOVERING', RUNTIME_RECOVERING_MESSAGE, 503);
    }

    try {
      return await super.fetch(switchPort(request, this.defaultPort));
    } catch (error) {
      await this.beginUnexpectedRecovery({
        trigger: 'request',
        cause: {
          kind: 'transport_interrupted',
          errorName: error instanceof Error ? error.name : 'unknown',
        },
        promptDisposition: 'none',
      });
      return recoveryResponse('RUNTIME_RECOVERING', RUNTIME_RECOVERING_MESSAGE, 503);
    }
  }

  async resumeRuntime(agentSessionId?: string): Promise<VmAgentContainerRecoveryResult> {
    const lifecycle = await this.ctx.storage.get<LifecycleStatus>('lifecycleStatus');
    if (lifecycle !== 'running') return this.ensureAwake();
    let probeFailed = false;
    try {
      const config = await this.ctx.storage.get<VmAgentContainerLaunchConfig>('launchConfig');
      const context = config
        ? await loadRuntimeRecoveryContext(this.env, {
            workspaceId: config.workspaceId,
            preferredAgentSessionId: agentSessionId,
          })
        : null;
      if (!config || !context) return stoppedRecoveryResult();
      // Unlike the SDK fetch, this read cannot restart compute. Stop may win
      // while it waits: recheck lifecycle under the mutex before any mutation.
      const container = this.ctx.container;
      if (!container) {
        probeFailed = true;
        throw new Error('runtime_not_running');
      }
      const input = {
        env: this.env,
        userId: context.userId,
        nodeId: config.nodeId,
        workspaceId: config.workspaceId,
        agentSessionId: context.agentSessionId,
        vmAgentPort: config.vmAgentPort,
        containerFetch: (request: Request, port: number) =>
          container.getTcpPort(port).fetch(request.url, request),
      };
      const target = toRuntimeRecoveryTarget(config, context);
      const observed = await loadLiveAgentResumeAuthority(this.env, target, context);
      let state: Awaited<ReturnType<typeof inspectObservedRuntimeAgent>>;
      try {
        state = container.running ? await inspectObservedRuntimeAgent(input, observed) : 'missing';
      } catch (error) {
        probeFailed = true;
        throw error;
      }
      const resumed = await this.withLifecycleLock(
        async (): Promise<VmAgentContainerRecoveryResult | null> => {
          // A pending startup release owns admission even before D1 finalizes.
          await assertStartupSleepAdmission(this.ctx.storage);
          if ((await this.ctx.storage.get<LifecycleStatus>('lifecycleStatus')) !== 'running')
            return stoppedRecoveryResult();
          if (state === 'missing') return null;
          if (state === 'unready') return inactiveAgentResumeFailure();
          return reconcileObservedRuntimeAgent(input, target, context, observed, state);
        }
      );
      if (resumed) return resumed;
      await this.beginUnexpectedRecovery({
        trigger: 'request',
        cause: { kind: 'missing_session_host', httpStatus: 404 },
        promptDisposition: 'none',
      });
    } catch (error) {
      if (!probeFailed) {
        log.warn('vm_agent_container_live_agent_resume_failed', {
          errorName: error instanceof Error ? error.name : 'unknown',
        });
        return inactiveAgentResumeFailure();
      }
      await this.beginUnexpectedRecovery({
        trigger: 'request',
        cause: {
          kind: 'transport_interrupted',
          errorName: error instanceof Error ? error.name : 'unknown',
        },
        promptDisposition: 'none',
      });
    }
    return this.ensureAwake();
  }

  /**
   * A caller stopped waiting for its request. Its limit says how long that caller could wait, not
   * whether the container is alive, so ask the vm-agent before retiring a runtime that may only be
   * busy. The request itself keeps running, and the caller gets its own timeout error.
   */
  async markRequestInterrupted(input: {
    method: string;
    errorName: string;
  }): Promise<VmAgentContainerRecoveryResult> {
    let answers = false;
    const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(input.method.toUpperCase());
    const state = await this.beginUnexpectedRecovery({
      trigger: 'request',
      cause: { kind: 'transport_interrupted', errorName: input.errorName },
      promptDisposition: mutating ? 'manual_retry' : 'none',
      unless: async () => {
        answers = await vmAgentAnswers(
          this.ctx.container,
          this.defaultPort,
          getNodeAgentBackgroundRequestTimeoutMs(this.env)
        );
        if (answers) return true;
        // Sleep does not take the lifecycle lock, so it can begin while the agent is asked.
        // As in onStop and onError, a container put to sleep has nothing to recover.
        const status = await this.ctx.storage.get<LifecycleStatus>('lifecycleStatus');
        return status === 'sleeping' || status === 'sleep-preparing';
      },
    });
    if (answers) return { ok: true, status: 'running' };
    if (!state) {
      const status = await this.ctx.storage.get<LifecycleStatus>('lifecycleStatus');
      if (status === 'stopped' || status === 'stopping') {
        return stoppedRecoveryResult();
      }
    }
    return {
      ok: false,
      status: 'recovering',
      code: mutating ? 'RUNTIME_REQUEST_INTERRUPTED' : 'RUNTIME_RECOVERING',
      message: mutating ? RUNTIME_REQUEST_INTERRUPTED_MESSAGE : RUNTIME_RECOVERING_MESSAGE,
    };
  }

  async stopForUser(): Promise<void> {
    await this.markActiveWorkEnded('user_stop');
    await this.withLifecycleLock(async () => {
      await this.ctx.storage.put('lifecycleStatus', 'stopping' satisfies LifecycleStatus);
      await this.ctx.storage.delete(RECOVERY_STATE_KEY);
      await this.ctx.storage.delete(SOURCE_TASK_WAKE_GUARD_KEY);
    });
    await this.stop();
  }

  async sleepForUser(expected?: StartupSleepStopInput): Promise<void> {
    if (expected) {
      await this.withLifecycleLock(async () => {
        const config = await this.ctx.storage.get<VmAgentContainerLaunchConfig>('launchConfig');
        if (!config) throw new Error('Startup container launch identity is missing');
        await stopContainerForStartupSleep({
          env: this.env,
          storage: this.ctx.storage,
          expected,
          nodeId: config.nodeId,
          workspaceId: config.workspaceId,
          isRunning: () => {
            if (!this.ctx.container) throw new Error('Container runtime state is unavailable');
            return this.ctx.container.running;
          },
          stop: () => this.stop(),
          endActiveWork: () => this.markActiveWorkEnded('user_sleep'),
          verifyMutationFence: (scope, deadlineAt) =>
            verifyStartupSleepMutationFence({
              env: this.env,
              nodeId: config.nodeId,
              port: config.vmAgentPort,
              scope,
              deadlineAt,
              fetch: (request) => {
                if (!this.ctx.container?.running)
                  throw new Error('Startup container runtime is unavailable');
                return this.ctx.container.getTcpPort(config.vmAgentPort).fetch(request);
              },
            }),
          clearRecovery: async () => {
            await this.ctx.storage.delete(RECOVERY_STATE_KEY);
            await this.ctx.storage.delete(SOURCE_TASK_WAKE_GUARD_KEY);
          },
        });
      });
      return;
    }
    await this.markActiveWorkEnded('user_sleep');
    await this.ctx.storage.put('lifecycleStatus', 'sleeping' satisfies LifecycleStatus);
    await this.ctx.storage.delete(SOURCE_TASK_WAKE_GUARD_KEY);
    await this.stop();
  }

  async destroyForUser(): Promise<void> {
    await this.markActiveWorkEnded('user_destroy');
    this.wakeStart?.abort();
    await this.withLifecycleLock(async () => {
      await this.ctx.storage.put('lifecycleStatus', 'stopping' satisfies LifecycleStatus);
      await this.ctx.storage.delete(RECOVERY_STATE_KEY);
      await this.ctx.storage.delete(SOURCE_TASK_WAKE_GUARD_KEY);
      await this.ctx.storage.delete(SAM_TOOLS_AUTH_KEY);
    });
    await this.destroy();
    this.unloadInBackground();
  }

  private unloadInBackground(): void {
    this.unloadFailed = false;
    this.ctx.waitUntil(
      this.unloadAfterDestroy().catch(async (error: unknown) => {
        this.unloadFailed = true;
        log.warn('vm_agent_container_unload_failed', {
          errorName: error instanceof Error ? error.name : 'unknown',
        });
        // A sleeping chat has no alarm that could store its end. Once it is stored, none is needed.
        const status = await this.ctx.storage.get<LifecycleStatus>('lifecycleStatus');
        if (status === 'stopping' && (await this.ctx.storage.getAlarm()) === null)
          await this.ctx.storage.setAlarm(Date.now());
      })
    );
  }

  /**
   * Cloudflare gives a loaded object of a container class a machine, which holds a container slot,
   * also when its container was just destroyed (seen on a test installation). An ended chat needs
   * none, so its object does not stay loaded. Requests that the container never answered can keep
   * it loaded for good. Nothing is unloaded before the end is stored, or when the chat started again.
   */
  private async unloadAfterDestroy(): Promise<void> {
    await this.waitBeforeUnload();
    const status = () => this.ctx.storage.get<LifecycleStatus>('lifecycleStatus');
    if ((await status()) === 'stopping') await this.onStop({ exitCode: 0, reason: 'exit' });
    // Cloudflare runs an interrupted alarm again, which would load the object again.
    await this.latestAlarm.catch(() => {});
    if ((await status()) !== 'stopped') return;
    // An alarm would load the object again.
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.sync();
    if ((await status()) !== 'stopped') return;
    log.info('vm_agent_container_unloaded_after_destroy', {});
    this.ctx.abort('The container of this ended chat was destroyed');
  }

  /**
   * Lets the answer to the teardown leave. The setting is read while this waits, and the default is
   * also the limit of that read: a slow or failed one ends in the default, not in a later unload.
   */
  private async waitBeforeUnload(): Promise<void> {
    const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const startedAt = Date.now();
    const delayMs = await Promise.race([
      resolveAdminSetting(this.env, 'operations.instantUnloadDelayMs')
        .then(Number)
        .catch(() => DEFAULT_CF_CONTAINER_UNLOAD_DELAY_MS),
      pause(DEFAULT_CF_CONTAINER_UNLOAD_DELAY_MS).then(() => DEFAULT_CF_CONTAINER_UNLOAD_DELAY_MS),
    ]);
    await pause(delayMs - (Date.now() - startedAt));
  }

  async markActiveWorkStarted(input: {
    workspaceId: string;
    agentSessionId: string;
    reason: string;
  }): Promise<void> {
    const config = await this.ctx.storage.get<VmAgentContainerLaunchConfig>('launchConfig');
    await startActiveWork(this.activeWorkRuntime(), config?.nodeId ?? input.workspaceId, input);
  }

  async markActiveWorkEnded(reason: string): Promise<void> {
    await endActiveWork(this.activeWorkRuntime(), reason);
  }

  async inspectLifecycle(): Promise<VmAgentContainerLifecycleInspection> {
    return inspectStoredVmAgentContainerLifecycle(
      this.ctx.storage,
      RECOVERY_STATE_KEY,
      ACTIVE_WORK_KEY
    );
  }

  async renewActiveWorkKeepalive(): Promise<void> {
    await renewActiveWork(this.activeWorkRuntime());
  }

  /**
   * Record the real SAM tools token of a session SAM is about to create in this container, so the
   * outbound interception handler can attach it without the token ever entering the container.
   * Called by the control plane; a wake records its own fresh token (`resetSamToolsAuth`).
   */
  async recordSamToolsAuth(agentSessionId: string, token: string): Promise<void> {
    await recordSamToolsAuth(this.ctx.storage, agentSessionId, token);
  }

  /** Whether this container's sessions already reach SAM's tools through the internal address. */
  async holdsSamToolsAuth(): Promise<boolean> {
    return hasSamToolsAuth(this.ctx.storage);
  }

  /**
   * Handle an intercepted Instant SAM tools request (`http://sam-tools.internal/s/<id>/mcp`):
   * validate the address's session id against those recorded for this container, attach the
   * token, and forward to the real control-plane MCP surface. See
   * `vm-agent-container-sam-tools-forward.ts`.
   */
  async handleSamToolsOutbound(request: Request): Promise<Response> {
    const startedAt = Date.now();
    const result = await handleSamToolsOutboundForContainer(
      request,
      this.ctx.storage,
      this.env.BASE_DOMAIN,
      samToolsLoopbackFrom(this.ctx.exports)
    );
    // Identifiers only: never the token, headers or body.
    const fields = {
      containerId: this.ctx.id.toString(),
      containerName: this.ctx.id.name ?? null,
      outcome: result.outcome,
      requestedSessionId: result.requestedSessionId,
      method: request.method,
      status: result.response.status,
      headersMs: Date.now() - startedAt,
    };
    if (result.outcome === 'forwarded') {
      log.info('sam_tools.outbound_forwarded', fields);
    } else {
      log.warn('sam_tools.outbound_refused', fields);
    }
    return result.response;
  }

  override async onStart(): Promise<void> {
    log.info('vm_agent_container_runtime_started', {});
  }

  /**
   * The SDK's alarm sets the next alarm before it handles the end of the container, and deletes it
   * afterwards. Handling it takes long enough here for that next alarm to start, and
   * `unloadAfterDestroy` waits for a running alarm. So for a chat that ended, SAM handles the end
   * and sets no next alarm. If that fails, the alarm throws and Cloudflare tries it again.
   */
  override async alarm(...args: Parameters<Container['alarm']>): Promise<void> {
    this.latestAlarm = this.runAlarm(...args);
    return this.latestAlarm;
  }

  private async runAlarm(...args: Parameters<Container['alarm']>): Promise<void> {
    const status = await this.ctx.storage.get<LifecycleStatus>('lifecycleStatus');
    const ended = status === 'stopping' || status === 'stopped';
    if (!ended || this.ctx.container?.running) return super.alarm(...args);
    await this.onStop({ exitCode: 0, reason: 'exit' });
    await this.ctx.storage.deleteAlarm();
    if (this.unloadFailed) this.unloadInBackground();
  }

  override async onStop(params: {
    exitCode: number;
    reason: 'exit' | 'runtime_signal';
  }): Promise<void> {
    // SDK readiness awaits callbacks while its owning start holds lifecycleChain.
    // That start's result handles failure; prior stopped events must not reenter it.
    if (this.guardedSdkStart) return;
    const status = await this.ctx.storage.get<LifecycleStatus>('lifecycleStatus');
    if (
      status === 'expired' ||
      status === 'sleeping' ||
      status === 'sleep-preparing' ||
      status === 'recovering' ||
      status === 'waking' ||
      status === 'restoring' ||
      status === 'degraded' ||
      status === 'stopped'
    ) {
      return;
    }
    if (status === 'stopping') return this.storeRequestedEnd();
    if (status === 'launching') {
      await this.markRuntimeEnded('error', 'Instant runtime failed during initial launch.');
      await this.ctx.storage.put('lifecycleStatus', 'error' satisfies LifecycleStatus);
      return;
    }

    await this.beginUnexpectedRecovery({
      trigger: 'stop',
      cause: {
        kind: 'container_stop',
        reason: params.reason,
        exitCode: params.exitCode,
      },
      promptDisposition: 'none',
    });
  }

  /**
   * The alarm and the teardown can both come here. They share one write, so neither takes the end
   * for stored while the other still stores it.
   */
  private storeRequestedEnd(): Promise<void> {
    this.storingEnd ??= (async () => {
      await this.markRuntimeEnded('stopped', 'Container stopped by user request');
      await this.ctx.storage.put('lifecycleStatus', 'stopped' satisfies LifecycleStatus);
    })().finally(() => {
      this.storingEnd = null;
    });
    return this.storingEnd;
  }

  override async onActivityExpired(): Promise<void> {
    const activeWork = await this.ctx.storage.get<ActiveWorkState>(ACTIVE_WORK_KEY);
    if (activeWork?.status === 'active' && Date.now() < activeWork.deadlineAt) {
      await this.renewActiveWorkKeepalive();
      return;
    }
    // Check ProjectData harness work lease before committing to sleep.
    // The container's own ActiveWorkState tracks prompt-level keepalive,
    // but Claude SDK background tasks report separately to ProjectData
    // via the vm-agent's ACP extension handler (nudgeHarnessActivityReport).
    if (activeWork?.agentSessionId) {
      const config = await this.ctx.storage.get<VmAgentContainerLaunchConfig>('launchConfig');
      if (config) {
        try {
          const { isHarnessWorkLeaseActive, parseHarnessWorkConfig } =
            await import('../services/session-idleness');
          const projectDataService = await import('../services/project-data');
          const timeoutMs = parsePositiveInt(
            this.env.CF_CONTAINER_HARNESS_LEASE_CHECK_TIMEOUT_MS,
            DEFAULT_CF_CONTAINER_HARNESS_LEASE_CHECK_TIMEOUT_MS
          );
          const state = await Promise.race([
            projectDataService.getSessionState(
              this.env,
              config.projectId,
              activeWork.agentSessionId
            ),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error('harness lease check timed out')), timeoutMs)
            ),
          ]);
          if (
            state &&
            isHarnessWorkLeaseActive(state, new Date(), parseHarnessWorkConfig(this.env))
          ) {
            log.info('vm_agent_container_sleep_deferred_harness_work', {
              nodeId: config.nodeId,
              workspaceId: config.workspaceId,
              agentSessionId: activeWork.agentSessionId,
            });
            await this.renewActivityTimeout();
            return;
          }
        } catch (error) {
          // Fail closed: unknown harness state must not authorize a destructive
          // action (rule 58). Renew the timeout and retry on the next cycle;
          // bounded by DEFAULT_HARNESS_BACKGROUND_WORK_MAX_DURATION_MS once
          // ProjectData recovers, and by the 24h node-lifetime sweep.
          log.warn('vm_agent_container_harness_lease_check_failed', {
            nodeId: config.nodeId,
            workspaceId: config.workspaceId,
            agentSessionId: activeWork.agentSessionId,
            error: error instanceof Error ? error.message : String(error),
          });
          await this.renewActivityTimeout();
          return;
        }
      }
    }
    // Close the request gate before crossing D1/ProjectData boundaries. A
    // follow-up accepted after this point remains in durable delivery instead
    // of racing the final snapshot and being cut off by stop().
    await this.ctx.storage.put('lifecycleStatus', 'sleep-preparing' satisfies LifecycleStatus);
    let sleepResult: 'sleeping' | 'retry' | 'aborted' = 'retry';
    try {
      sleepResult = await this.markRuntimeSleeping(
        'Container idle timeout expired; container is sleeping.'
      );
    } catch (error) {
      log.warn('vm_agent_container_sleep_commit_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (sleepResult !== 'sleeping') {
      // Fail closed: the container remains physically live. Keep the request
      // gate closed for a durable roll-forward, but reopen it when the attempt
      // was cancelled before the point of no return (for example by a prompt).
      if (sleepResult === 'aborted') {
        await this.ctx.storage.put('lifecycleStatus', 'running' satisfies LifecycleStatus);
      }
      await this.renewActivityTimeout();
      return;
    }
    await this.ctx.storage.put('lifecycleStatus', 'sleeping' satisfies LifecycleStatus);
    await this.stop();
  }

  override async onError(error: unknown): Promise<void> {
    if (this.guardedSdkStart) return;
    const status = await this.ctx.storage.get<LifecycleStatus>('lifecycleStatus');
    if (status === 'stopping') return this.storeRequestedEnd();
    if (status === 'launching') {
      await this.markRuntimeEnded('error', 'Instant runtime failed during initial launch.');
      await this.ctx.storage.put('lifecycleStatus', 'error' satisfies LifecycleStatus);
      return;
    }
    if (
      status === 'stopped' ||
      status === 'sleeping' ||
      status === 'sleep-preparing' ||
      status === 'expired'
    )
      return;

    await this.beginUnexpectedRecovery({
      trigger: 'error',
      cause: {
        kind: 'container_error',
        errorName: error instanceof Error ? error.name : 'unknown',
      },
      promptDisposition: 'none',
    });
  }

  private async assertSourceTaskGuard(
    sourceTaskGuard?: VmAgentContainerRequestGuard
  ): Promise<void> {
    if (!sourceTaskGuard) return;
    const site = 'vm_agent_container.source_task_guard';
    const refusal = await findSessionRecoverySourceTaskGuardRefusal(
      this.env,
      sourceTaskGuard,
      site
    );
    if (refusal) throw refusal;
  }

  private async clearSourceTaskWakeGuard(
    sourceTaskGuard?: VmAgentContainerRequestGuard
  ): Promise<void> {
    if (!sourceTaskGuard) return;
    await this.withLifecycleLock(async () => {
      const owner = await this.ctx.storage.get<VmAgentContainerRequestGuard>(
        SOURCE_TASK_WAKE_GUARD_KEY
      );
      if (sameSourceTaskGuard(owner, sourceTaskGuard)) {
        await this.ctx.storage.delete(SOURCE_TASK_WAKE_GUARD_KEY);
      }
    });
  }

  private async abortRevokedSourceTaskWake(
    sourceTaskGuard: VmAgentContainerRequestGuard
  ): Promise<void> {
    await this.withLifecycleLock(async () => {
      const owner = await this.ctx.storage.get<VmAgentContainerRequestGuard>(
        SOURCE_TASK_WAKE_GUARD_KEY
      );
      if (!sameSourceTaskGuard(owner, sourceTaskGuard)) return;
      const lifecycle = await this.ctx.storage.get<LifecycleStatus>('lifecycleStatus');
      if (
        lifecycle === 'stopping' ||
        lifecycle === 'stopped' ||
        lifecycle === 'expired' ||
        lifecycle === 'sleeping'
      ) {
        await this.ctx.storage.delete(SOURCE_TASK_WAKE_GUARD_KEY);
        return;
      }
      const config = await this.ctx.storage.get<VmAgentContainerLaunchConfig>('launchConfig');
      await this.ctx.storage.put('lifecycleStatus', 'sleep-preparing' satisfies LifecycleStatus);
      await this.clearKeepaliveSchedule();
      await this.markActiveWorkEnded('source_task_authority_revoked');
      try {
        await this.stop();
      } catch (error) {
        log.warn('vm_agent_container_revoked_wake_stop_failed', {
          errorName: error instanceof Error ? error.name : 'unknown',
        });
        return;
      }
      if (config) {
        await persistRuntimeSleepingAfterRevokedWake(this.env, config);
      }
      await this.ctx.storage.delete(SOURCE_TASK_WAKE_GUARD_KEY);
      await this.ctx.storage.put('lifecycleStatus', 'sleeping' satisfies LifecycleStatus);
    });
  }

  private async prepareForRequest(
    sourceTaskGuard?: VmAgentContainerRequestGuard
  ): Promise<VmAgentContainerRecoveryResult> {
    const status = await this.ctx.storage.get<LifecycleStatus>('lifecycleStatus');
    if (status === 'running' || status === 'launching') {
      return { ok: true, status: 'running' };
    }
    if (status === 'sleep-preparing') {
      return {
        ok: false,
        status: 'recovering',
        code: 'RUNTIME_RECOVERING',
        message: RUNTIME_RECOVERING_MESSAGE,
      };
    }
    if (status === 'stopping' || status === 'stopped') {
      return stoppedRecoveryResult();
    }
    return this.ensureAwake(sourceTaskGuard);
  }

  private async ensureAwake(
    sourceTaskGuard?: VmAgentContainerRequestGuard
  ): Promise<VmAgentContainerRecoveryResult> {
    const run = this.wakeChain.then(async () => {
      await assertStartupSleepAdmission(this.ctx.storage);
      let status = await this.ctx.storage.get<LifecycleStatus>('lifecycleStatus');
      if (status === 'running' || status === 'launching') {
        return { ok: true, status: 'running' } satisfies VmAgentContainerRecoveryResult;
      }
      if (status === 'stopping' || status === 'stopped') {
        return stoppedRecoveryResult();
      }

      let recovery: RuntimeRecoveryState | null | undefined =
        await this.ctx.storage.get(RECOVERY_STATE_KEY);
      if (!recovery) {
        const trigger: RuntimeRecoveryTrigger = status === 'sleeping' ? 'idle' : 'error';
        const cause: RuntimeRecoveryCause =
          status === 'sleeping'
            ? { kind: 'idle_sleep' }
            : { kind: 'container_error', errorName: 'legacy_terminal_state' };
        recovery = await this.beginUnexpectedRecovery({
          trigger,
          cause,
          promptDisposition: 'none',
        });
        status = await this.ctx.storage.get<LifecycleStatus>('lifecycleStatus');
      }

      // A concurrent stopForUser()/destroyForUser() runs on the same
      // lifecycleChain as beginUnexpectedRecovery above, so an explicit stop can
      // land between beginUnexpectedRecovery returning and this unlocked
      // continuation — flipping lifecycleStatus to 'stopping' and deleting the
      // recovery record. 'stopping' is terminal exactly like 'stopped'; both must
      // short-circuit here so we never re-arm recovery or wake a container the
      // user just stopped ("explicit stop is terminal, never recover").
      if (status === 'stopping' || status === 'stopped') {
        return stoppedRecoveryResult();
      }
      if (!recovery) {
        return {
          ok: false,
          status: 'degraded',
          code: 'RUNTIME_RECOVERY_DEGRADED',
          message: RUNTIME_RECOVERY_DEGRADED_MESSAGE,
        } satisfies VmAgentContainerRecoveryResult;
      }

      // Once recovery is exhausted, exhaustRecovery() has already reconciled D1
      // and set lifecycleStatus 'error'. Return the same sanitized degraded result
      // without re-running the full reconciliation batch on every later request.
      if (recovery.phase === 'exhausted') {
        return {
          ok: false,
          status: 'degraded',
          code: 'RUNTIME_RECOVERY_DEGRADED',
          message: RUNTIME_RECOVERY_DEGRADED_MESSAGE,
        } satisfies VmAgentContainerRecoveryResult;
      }

      if (recovery.attempts >= this.getRuntimeSettings().recoveryMaxAttempts) {
        return this.exhaustRecovery(recovery);
      }

      recovery = {
        ...recovery,
        phase: 'waking',
        attempts: recovery.attempts + 1,
        updatedAt: Date.now(),
      };
      await this.ctx.storage.put(RECOVERY_STATE_KEY, recovery);
      await this.ctx.storage.put('lifecycleStatus', 'waking' satisfies LifecycleStatus);
      return this.wakeFromSnapshot(recovery, sourceTaskGuard);
    });
    this.wakeChain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async beginUnexpectedRecovery(input: {
    trigger: RuntimeRecoveryTrigger;
    cause: RuntimeRecoveryCause;
    promptDisposition: RuntimeRecoveryState['promptDisposition'];
    /** Asked under the lifecycle lock, once no recovery is known to be in progress. */
    unless?: () => Promise<boolean>;
  }): Promise<RuntimeRecoveryState | null> {
    return this.withLifecycleLock(async () => {
      const lifecycle = await this.ctx.storage.get<LifecycleStatus>('lifecycleStatus');
      if (lifecycle === 'stopping' || lifecycle === 'stopped' || lifecycle === 'expired') {
        return null;
      }

      const existing = await this.ctx.storage.get<RuntimeRecoveryState>(RECOVERY_STATE_KEY);
      if (existing) {
        if (
          input.promptDisposition === 'manual_retry' &&
          existing.promptDisposition !== 'manual_retry'
        ) {
          const promoted = {
            ...existing,
            promptDisposition: 'manual_retry' as const,
            updatedAt: Date.now(),
          };
          await this.ctx.storage.put(RECOVERY_STATE_KEY, promoted);
          return promoted;
        }
        return existing;
      }
      if (await input.unless?.()) return null;

      const config = await this.ctx.storage.get<VmAgentContainerLaunchConfig>('launchConfig');
      if (!config) return null;
      const activeWork = await this.ctx.storage.get<ActiveWorkState>(ACTIVE_WORK_KEY);
      const context = await loadRuntimeRecoveryContext(this.env, {
        workspaceId: config.workspaceId,
        preferredAgentSessionId: activeWork?.agentSessionId,
      });
      if (!context) return null;

      const persistedTarget = await persistRuntimeRecovering(
        this.env,
        toRuntimeRecoveryTarget(config, context)
      );
      if (persistedTarget === null) return null;

      const now = Date.now();
      const recovery: RuntimeRecoveryState = {
        version: 1,
        phase: 'pending',
        trigger: input.trigger,
        cause: input.cause,
        attempts: 0,
        promptDisposition: input.promptDisposition,
        agentSessionId: context.agentSessionId,
        startedAt: now,
        updatedAt: now,
      };
      await this.ctx.storage.put(RECOVERY_STATE_KEY, recovery);
      await this.ctx.storage.put('lifecycleStatus', 'recovering' satisfies LifecycleStatus);
      await this.clearKeepaliveSchedule();
      log.warn('vm_agent_container_recovery_started', {
        nodeId: config.nodeId,
        workspaceId: config.workspaceId,
        agentSessionId: context.agentSessionId,
        trigger: input.trigger,
        cause: input.cause,
        promptDisposition: input.promptDisposition,
      });
      return recovery;
    });
  }

  private async wakeFromSnapshot(
    recovery: RuntimeRecoveryState,
    sourceTaskGuard?: VmAgentContainerRequestGuard
  ): Promise<VmAgentContainerRecoveryResult> {
    const config = await this.ctx.storage.get<VmAgentContainerLaunchConfig>('launchConfig');
    if (!config) return this.degradeRecovery(recovery, 'launch');
    if (sourceTaskGuard) {
      await this.ctx.storage.put(SOURCE_TASK_WAKE_GUARD_KEY, sourceTaskGuard);
    }

    // loadRuntimeRecoveryContext reads D1; a query failure must degrade through the
    // sanitized recovery path, not escape as an uncaught 500. It sits outside the
    // restore try below, so guard it explicitly here.
    let context: Awaited<ReturnType<typeof loadRuntimeRecoveryContext>>;
    try {
      context = await loadRuntimeRecoveryContext(this.env, {
        workspaceId: config.workspaceId,
        preferredAgentSessionId: recovery.agentSessionId,
      });
    } catch (error) {
      log.warn('vm_agent_container_recovery_context_failed', {
        nodeId: config.nodeId,
        workspaceId: config.workspaceId,
        errorName: error instanceof Error ? error.name : 'unknown',
      });
      return this.degradeRecovery(recovery, 'unexpected');
    }
    if (!context) return this.degradeRecovery(recovery, 'unexpected');
    const target = toRuntimeRecoveryTarget(config, context);
    const restoring = { ...recovery, phase: 'restoring' as const, updatedAt: Date.now() };
    // Read before the start: SAM already sent the internal address to a container that is still
    // running with a recorded token. A new container has to say itself that it takes one.
    const runningOnInternalAddress =
      this.ctx.container?.running === true && (await hasSamToolsAuth(this.ctx.storage));

    try {
      // The generations persistRuntimeRecovering rotated for this runtime: the previous
      // container's node and workspace tokens stop authenticating once it committed.
      const nodeCallbackToken = await signNodeCallbackToken(config.nodeId, this.env, {
        callbackGeneration: context.nodeCallbackGeneration,
      });
      await this.assertSourceTaskGuard(sourceTaskGuard);
      // The start holds the lifecycle lock, for minutes when a container accepts connections and
      // never answers. Ending the chat needs that lock, so it ends the start first.
      const start = new AbortController();
      this.wakeStart = start;
      const started = await this.withLifecycleLock(async () => {
        await assertStartupSleepAdmission(this.ctx.storage);
        const lifecycle = await this.ctx.storage.get<LifecycleStatus>('lifecycleStatus');
        if (lifecycle === 'stopping' || lifecycle === 'stopped') return false;
        await this.startRuntime(config, { nodeCallbackToken }, start.signal);
        await this.ctx.storage.put(RECOVERY_STATE_KEY, restoring);
        await this.ctx.storage.put('lifecycleStatus', 'restoring' satisfies LifecycleStatus);
        return true;
      });
      if (!started) return stoppedRecoveryResult();
    } catch (error) {
      if (error instanceof SessionRecoveryAuthorityRevokedError) throw error;
      const ended = this.wakeStart?.signal.aborted === true;
      log.warn(
        ended
          ? 'vm_agent_container_recovery_launch_ended_by_teardown'
          : 'vm_agent_container_recovery_launch_failed',
        {
          nodeId: config.nodeId,
          workspaceId: config.workspaceId,
          errorName: error instanceof Error ? error.name : 'unknown',
        }
      );
      return this.degradeRecovery(recovery, 'launch', target);
    } finally {
      this.wakeStart = null;
    }

    let restoreMcp: Awaited<ReturnType<typeof prepareSessionRestoreMcp>> | undefined;
    let retainRestoreMcp = false;
    try {
      const workspaceCallbackToken = await signCallbackToken(config.workspaceId, this.env, {
        callbackGeneration: context.workspaceCallbackGeneration,
      });
      const { token } = await signNodeManagementToken(
        context.userId,
        config.nodeId,
        config.workspaceId,
        this.env
      );
      // A new Worker can briefly reach the prior container image during rollout.
      // Probe this live host before restoring; old decoders ignore unknown contract fields.
      const capabilityResponse = await this.containerFetch(
        new Request(
          `http://localhost:${config.vmAgentPort}/workspaces/${config.workspaceId}/agent-capabilities`,
          {
            headers: {
              Authorization: `Bearer ${token}`,
              'X-SAM-Node-Id': config.nodeId,
              'X-SAM-Workspace-Id': config.workspaceId,
            },
            signal: AbortSignal.timeout(this.getRuntimeSettings().portReadyTimeoutMs),
          }
        ),
        config.vmAgentPort
      );
      if (!capabilityResponse.ok) {
        return this.degradeRecovery(restoring, 'restore_http', target, capabilityResponse.status);
      }
      const capabilities = await capabilityResponse.json();
      assertSessionRuntimeContractCapability(capabilities);
      // Wake the SAM tools through the token-less internal address only when the kill switch is on
      // AND this live container (which may predate the capability during a rollout) advertises it,
      // or was already sent it before this recovery. Both halves are re-evaluated here against this
      // exact container, never assumed from a deploy.
      const samToolsInternalAddress =
        (runningOnInternalAddress || capabilityAdvertisesSamToolsLocalAddress(capabilities)) &&
        (await isInstantSamToolsLocalAddressSwitchEnabled(this.env));
      await this.assertSourceTaskGuard(sourceTaskGuard);
      const restoreWorkspace = await loadInstantRestoreWorkspace(this.env, {
        workspaceId: config.workspaceId,
        userId: context.userId,
        projectId: config.projectId,
        chatSessionId: context.chatSessionId,
      });
      await this.assertSourceTaskGuard(sourceTaskGuard);
      const workspaceResponse = await this.containerFetch(
        new Request(`http://localhost:${config.vmAgentPort}/workspaces`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            'X-SAM-Node-Id': config.nodeId,
            'X-SAM-Workspace-Id': config.workspaceId,
          },
          body: JSON.stringify({
            ...restoreWorkspace,
            callbackToken: workspaceCallbackToken,
            lightweight: true,
            projectId: config.projectId,
            taskId: context.runtimeContract?.taskContext?.taskId,
          }),
          signal: AbortSignal.timeout(getCfContainerCreateWorkspaceTimeoutMs(this.env)),
        }),
        config.vmAgentPort
      );
      if (!workspaceResponse.ok) {
        return this.degradeRecovery(restoring, 'restore_http', target, workspaceResponse.status);
      }
      await this.assertSourceTaskGuard(sourceTaskGuard);
      restoreMcp = await prepareSessionRestoreMcp(this.env, {
        userId: context.userId,
        projectId: config.projectId,
        workspaceId: config.workspaceId,
        chatSessionId: context.chatSessionId,
        agentSessionId: context.agentSessionId,
        runtimeContract: context.runtimeContract,
        callbackGeneration: context.workspaceCallbackGeneration,
        samToolsInternalAddress,
      });
      // Record the fresh token to this container's own DO storage BEFORE the agent session is
      // created, so the outbound interception handler can attach it to the token-less internal
      // address the moment the woken agent makes its first SAM tools call. The real token never
      // enters the container.
      await resetSamToolsAuth(
        this.ctx.storage,
        samToolsInternalAddress
          ? { agentSessionId: context.agentSessionId, token: restoreMcp.token }
          : null
      );
      // A fresh Instant process has no session MCP map or SQLite credentials.
      // Reuse authenticated session creation without starting a new agent context.
      await this.assertSourceTaskGuard(sourceTaskGuard);
      const createResponse = await this.containerFetch(
        new Request(
          `http://localhost:${config.vmAgentPort}/workspaces/${config.workspaceId}/agent-sessions`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
              'X-SAM-Node-Id': config.nodeId,
              'X-SAM-Workspace-Id': config.workspaceId,
            },
            body: JSON.stringify({
              sessionId: context.agentSessionId,
              label: 'Restored session',
              chatSessionId: context.chatSessionId,
              projectId: config.projectId,
              mcpServers: restoreMcp.mcpServers,
            }),
            signal: AbortSignal.timeout(this.getRuntimeSettings().portReadyTimeoutMs),
          }
        ),
        config.vmAgentPort
      );
      if (!createResponse.ok) {
        return this.degradeRecovery(restoring, 'restore_http', target, createResponse.status);
      }
      const freshStartInput = {
        workspaceId: config.workspaceId,
        nodeId: config.nodeId,
        projectId: config.projectId,
        userId: context.userId,
        chatSessionId: context.chatSessionId,
        agentSessionId: context.agentSessionId,
        startedAt: recovery.startedAt,
        contract: context.runtimeContract,
        mcpServers: restoreMcp.mcpServers,
      };
      let freshStart = await instantTranscriptFallbackStart(this.env, freshStartInput);
      if (!freshStart) {
        const restoreUrl = new URL(
          `http://localhost:${config.vmAgentPort}/workspaces/${config.workspaceId}/agent-sessions/${context.agentSessionId}/restore`
        );
        await this.assertSourceTaskGuard(sourceTaskGuard);
        const restoreResponse = await this.containerFetch(
          new Request(restoreUrl.toString(), {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
              'X-SAM-Node-Id': config.nodeId,
              'X-SAM-Workspace-Id': config.workspaceId,
            },
            body: JSON.stringify({
              chatSessionId: context.chatSessionId,
              runtime: 'cf-container',
              agentType: context.agentType,
              runtimeContract: context.runtimeContract,
              workspaceCallbackToken,
            }),
          }),
          config.vmAgentPort
        );
        const restoreBody = await restoreResponse.text().catch(() => '');
        if (!restoreResponse.ok) {
          return this.degradeRecovery(restoring, 'restore_http', target, restoreResponse.status);
        }
        let restored: Record<string, unknown> | null = null;
        try {
          restored = maybeJsonRecord(JSON.parse(restoreBody)) ?? null;
        } catch {
          // An explicit restored status is required before D1 can become running.
        }
        if (restored?.status === 'degraded')
          freshStart = await instantRecoveryPointStart(this.env, freshStartInput, restored);
        if (restored?.status !== 'restored' && !freshStart) {
          const lastAttempt = restoring.attempts >= this.getRuntimeSettings().recoveryMaxAttempts;
          if (restored?.status !== 'degraded' || !lastAttempt)
            return this.degradeRecovery(restoring, 'restore_status', target);
          await this.assertSourceTaskGuard(sourceTaskGuard);
          freshStart = await instantFailedRestoreStart(this.env, freshStartInput, restored);
        }
      }
      if (freshStart) {
        // The person's queued message that woke this chat is the fresh agent's first prompt.
        const start = await instantStartWithQueuedPrompt(
          this.env,
          freshStartInput,
          freshStart,
          capabilities
        );
        const started = await this.withLifecycleLock(async () => {
          const lifecycle = await this.ctx.storage.get<LifecycleStatus>('lifecycleStatus');
          if (lifecycle === 'stopping' || lifecycle === 'stopped') return null;
          await this.assertSourceTaskGuard(sourceTaskGuard);
          return this.containerFetch(
            new Request(
              `http://localhost:${config.vmAgentPort}/workspaces/${config.workspaceId}/agent-sessions/${context.agentSessionId}/start`,
              {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${token}`,
                  'Content-Type': 'application/json',
                  'X-SAM-Node-Id': config.nodeId,
                  'X-SAM-Workspace-Id': config.workspaceId,
                },
                body: JSON.stringify(start),
                signal: AbortSignal.timeout(this.getRuntimeSettings().portReadyTimeoutMs),
              }
            ),
            config.vmAgentPort
          );
        });
        if (!started) return stoppedRecoveryResult();
        if (!started.ok)
          return this.degradeRecovery(restoring, 'restore_http', target, started.status);
      }

      await this.assertSourceTaskGuard(sourceTaskGuard);
      const completed = await this.withLifecycleLock(async () => {
        const lifecycle = await this.ctx.storage.get<LifecycleStatus>('lifecycleStatus');
        if (lifecycle === 'stopping' || lifecycle === 'stopped') return false;
        // The lock may have been queued behind a stop or another lifecycle
        // operation. Revalidate after entering it and after the D1 commit.
        await this.assertSourceTaskGuard(sourceTaskGuard);
        const persisted = await persistRuntimeRecovered(
          this.env,
          target,
          restoring.promptDisposition
        );
        if (persisted === false) return false;
        await this.assertSourceTaskGuard(sourceTaskGuard);
        // Under the lock, so an explicit stop queued behind this wake lands after the commit. A
        // guarded wake is committed by the durable delivery that carries the guard, after its own
        // revalidation; a guard revoked before then re-sleeps the runtime onto intact markers.
        if (!sourceTaskGuard) await commitContainerWakeFromSleep(this.env, target);
        await this.ctx.storage.delete(RECOVERY_STATE_KEY);
        await this.ctx.storage.put('lifecycleStatus', 'running' satisfies LifecycleStatus);
        return true;
      });
      if (!completed) {
        // An explicit stop crossed the restore after startRuntime() already
        // launched a fresh container. Tear it down so the just-stopped session
        // does not leak compute until sleepAfter. this.stop() is idempotent/safe
        // if stopForUser() already issued it.
        await this.stop().catch(() => undefined);
        return stoppedRecoveryResult();
      }
      if (target.runtimeIncarnationId) {
        // Emit only after the incarnation-fenced recovery and lifecycle commit. Ordinary
        // healthy reconciliation above must not repeatedly release unrelated busy retries.
        this.ctx.waitUntil(
          signalSessionWakeReadyBestEffort(this.env, {
            projectId: target.projectId,
            chatSessionId: target.chatSessionId,
            workspaceId: target.workspaceId,
            agentSessionId: target.agentSessionId,
            runtimeReadyAt: Date.now(),
            fence: {
              runtime: 'cf-container',
              nodeId: target.nodeId,
              runtimeIncarnationId: target.runtimeIncarnationId,
            },
          })
        );
      }
      log.info('vm_agent_container_recovery_completed', {
        nodeId: config.nodeId,
        workspaceId: config.workspaceId,
        agentSessionId: context.agentSessionId,
        attempts: restoring.attempts,
        promptDisposition: restoring.promptDisposition,
      });
      retainRestoreMcp = true;
      return { ok: true, status: 'running' };
    } catch (error) {
      if (error instanceof SessionRecoveryAuthorityRevokedError) {
        if (sourceTaskGuard) await this.abortRevokedSourceTaskWake(sourceTaskGuard);
        throw error;
      }
      log.warn('vm_agent_container_recovery_restore_failed', {
        nodeId: config.nodeId,
        workspaceId: config.workspaceId,
        errorName: error instanceof Error ? error.name : 'unknown',
      });
      return this.degradeRecovery(restoring, 'unexpected', target);
    } finally {
      if (restoreMcp && !retainRestoreMcp) await restoreMcp.revoke().catch(() => undefined);
    }
  }

  private async degradeRecovery(
    recovery: RuntimeRecoveryState,
    kind: NonNullable<RuntimeRecoveryState['lastFailure']>['kind'],
    target?: RuntimeRecoveryTarget,
    httpStatus?: number
  ): Promise<VmAgentContainerRecoveryResult> {
    const degraded: RuntimeRecoveryState = {
      ...recovery,
      phase: 'degraded',
      updatedAt: Date.now(),
      lastFailure: { kind, ...(httpStatus === undefined ? {} : { httpStatus }) },
    };
    const applied = await this.withLifecycleLock(async () => {
      const lifecycle = await this.ctx.storage.get<LifecycleStatus>('lifecycleStatus');
      if (lifecycle === 'stopping' || lifecycle === 'stopped') return false;
      await this.ctx.storage.put(RECOVERY_STATE_KEY, degraded);
      await this.ctx.storage.put('lifecycleStatus', 'degraded' satisfies LifecycleStatus);
      return true;
    });
    if (!applied) {
      // A stop crossed the wake after startRuntime() launched a container (the
      // restore_http / restore_status / restore-catch degrade calls all run
      // post-launch). Tear it down before returning terminal. Idempotent/safe if
      // stopForUser() already stopped it.
      await this.stop().catch(() => undefined);
      return stoppedRecoveryResult();
    }
    await this.stop().catch(() => undefined);

    if (degraded.attempts >= this.getRuntimeSettings().recoveryMaxAttempts) {
      return this.exhaustRecovery(degraded, target);
    }
    return {
      ok: false,
      status: 'degraded',
      code: 'RUNTIME_RECOVERY_DEGRADED',
      message: RUNTIME_RECOVERY_DEGRADED_MESSAGE,
    };
  }

  private async exhaustRecovery(
    recovery: RuntimeRecoveryState,
    providedTarget?: RuntimeRecoveryTarget
  ): Promise<VmAgentContainerRecoveryResult> {
    const applied = await this.withLifecycleLock(async () => {
      const lifecycle = await this.ctx.storage.get<LifecycleStatus>('lifecycleStatus');
      if (lifecycle === 'stopping' || lifecycle === 'stopped') return false;
      const config = await this.ctx.storage.get<VmAgentContainerLaunchConfig>('launchConfig');
      let target = providedTarget;
      if (!target && config) {
        const context = await loadRuntimeRecoveryContext(this.env, {
          workspaceId: config.workspaceId,
          preferredAgentSessionId: recovery.agentSessionId,
        });
        if (context) target = toRuntimeRecoveryTarget(config, context);
      }
      const exhausted = { ...recovery, phase: 'exhausted' as const, updatedAt: Date.now() };
      await this.ctx.storage.put(RECOVERY_STATE_KEY, exhausted);
      await this.ctx.storage.put('lifecycleStatus', 'error' satisfies LifecycleStatus);
      if (target) {
        const persisted = await persistRuntimeRecoveryFailed(this.env, target);
        if (persisted === false) return false;
      }
      return true;
    });
    // The container may still run: a stop crossed exhaustion, or this object restarted during the
    // last attempt. Nothing can use it any more. Safe when it was already stopped.
    await this.stop().catch(() => undefined);
    if (!applied) return stoppedRecoveryResult();
    return {
      ok: false,
      status: 'degraded',
      code: 'RUNTIME_RECOVERY_DEGRADED',
      message: RUNTIME_RECOVERY_DEGRADED_MESSAGE,
    };
  }

  /** The SDK proxy can implicitly restart compute after its async health read. */
  override async startAndWaitForPorts(
    ...args: Parameters<Container['startAndWaitForPorts']>
  ): Promise<void> {
    await this.withLifecycleLock(async () => {
      await assertStartupSleepAdmission(this.ctx.storage);
      const status = await this.ctx.storage.get<LifecycleStatus>('lifecycleStatus');
      if (!status || !['running', 'launching', 'waking', 'restoring'].includes(status))
        throw new Error('Container lifecycle does not admit an implicit start');
      await this.startConfiguredContainer(...args);
    });
  }

  /** Explicit launch/wake already owns lifecycleChain; never acquire it recursively. */
  private async startConfiguredContainer(
    ...args: Parameters<Container['startAndWaitForPorts']>
  ): Promise<void> {
    this.guardedSdkStart = true;
    try {
      await startWithBootstrapRetry({
        start: () => super.startAndWaitForPorts(...args),
        isStopped: () => this.ctx.container?.running === false,
        onRetry: () =>
          log.warn('vm_agent_container_bootstrap_retry', {
            reason: 'baked_artifact_missing',
          }),
      });
      if (!this.ctx.container?.running) throw new Error('Container exited during guarded startup');
    } finally {
      this.guardedSdkStart = false;
    }
  }

  private async startRuntime(
    config: VmAgentContainerLaunchConfig,
    secrets: VmAgentContainerLaunchSecrets,
    abort?: AbortSignal
  ): Promise<void> {
    await this.startConfiguredContainer({
      ports: config.vmAgentPort,
      startOptions: {
        envVars: {
          NODE_ROLE: 'standalone',
          NODE_ID: config.nodeId,
          WORKSPACE_ID: config.workspaceId,
          PROJECT_ID: config.projectId,
          CHAT_SESSION_ID: config.chatSessionId,
          CONTROL_PLANE_URL: config.controlPlaneUrl,
          CALLBACK_TOKEN: secrets.nodeCallbackToken,
          REPOSITORY: config.repository,
          BRANCH: config.branch,
          WORKSPACE_DIR: config.workspaceDir,
          CONTAINER_WORK_DIR: config.workspaceDir,
          CONTAINER_MODE: 'false',
          PORT_SCAN_ENABLED: 'false',
          VM_AGENT_PORT: String(config.vmAgentPort),
          VM_AGENT_PROTOCOL: 'http',
          COOKIE_SECURE: 'true',
          ...(this.env.SESSION_SNAPSHOT_OPERATION_TIMEOUT
            ? {
                SESSION_SNAPSHOT_OPERATION_TIMEOUT: this.env.SESSION_SNAPSHOT_OPERATION_TIMEOUT,
              }
            : {}),
          ...(this.env.SESSION_SNAPSHOT_PROGRESS_REPORT_INTERVAL
            ? {
                SESSION_SNAPSHOT_PROGRESS_REPORT_INTERVAL:
                  this.env.SESSION_SNAPSHOT_PROGRESS_REPORT_INTERVAL,
              }
            : {}),
          ...(this.env.SESSION_SNAPSHOT_UPLOAD_RESPONSE_HEADER_TIMEOUT
            ? {
                SESSION_SNAPSHOT_UPLOAD_RESPONSE_HEADER_TIMEOUT:
                  this.env.SESSION_SNAPSHOT_UPLOAD_RESPONSE_HEADER_TIMEOUT,
              }
            : {}),
          ...(this.env.SESSION_SNAPSHOT_PROGRESS_REPORT_TIMEOUT
            ? {
                SESSION_SNAPSHOT_PROGRESS_REPORT_TIMEOUT:
                  this.env.SESSION_SNAPSHOT_PROGRESS_REPORT_TIMEOUT,
              }
            : {}),
          ...(this.env.CF_CONTAINER_CLONE_FILTER
            ? { STANDALONE_CLONE_FILTER: this.env.CF_CONTAINER_CLONE_FILTER }
            : {}),
        },
        labels: {
          nodeId: config.nodeId,
          workspaceId: config.workspaceId,
          runtime: 'cf-container',
        },
      },
      cancellationOptions: {
        portReadyTimeoutMS: this.getRuntimeSettings().portReadyTimeoutMs,
        ...(abort ? { abort } : {}),
      },
    });
  }

  private withLifecycleLock<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.lifecycleChain.then(operation);
    this.lifecycleChain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private activeWorkRuntime(): ActiveWorkRuntime {
    const settings = this.getRuntimeSettings();
    return {
      storage: this.ctx.storage,
      activeWorkMaxMs: settings.activeWorkMaxMs,
      renewIntervalMs: settings.keepaliveRenewIntervalMs,
      renewActivityTimeout: () => this.renewActivityTimeout(),
      replaceSchedule: (delayMs) => this.replaceKeepaliveSchedule(delayMs),
      clearSchedule: () => this.clearKeepaliveSchedule(),
    };
  }

  private getRuntimeSettings() {
    return resolveRuntimeSettings(this.env, {
      portReadyTimeoutMs: DEFAULT_CF_CONTAINER_PORT_READY_TIMEOUT_MS,
      activeWorkMaxMs: DEFAULT_CF_CONTAINER_ACTIVE_WORK_MAX_MS,
      keepaliveRenewIntervalMs: DEFAULT_CF_CONTAINER_KEEPALIVE_RENEW_INTERVAL_MS,
      recoveryMaxAttempts: DEFAULT_CF_CONTAINER_RECOVERY_MAX_ATTEMPTS,
    });
  }

  private async replaceKeepaliveSchedule(delayMs: number): Promise<void> {
    await this.clearKeepaliveSchedule();
    await this.schedule(Math.max(1, Math.ceil(delayMs / 1000)), KEEPALIVE_CALLBACK);
  }

  private async clearKeepaliveSchedule(): Promise<void> {
    await this.deleteSchedules(KEEPALIVE_CALLBACK);
  }

  private async markRuntimeSleeping(message: string): Promise<'sleeping' | 'retry' | 'aborted'> {
    const config = await this.ctx.storage.get<VmAgentContainerLaunchConfig>('launchConfig');
    if (!config) return 'aborted';
    const { drizzle } = await import('drizzle-orm/d1');
    const schema = await import('../db/schema');
    const {
      beginSessionSnapshotStopping,
      claimSessionSnapshotSleep,
      deferSessionSnapshotStopping,
      failSessionSnapshotSleepBeforeTeardown,
      finalizeSessionSnapshotSleeping,
      getRestorableSessionSnapshot,
      isSessionSnapshotSleepReleasable,
      verifySessionSnapshotArtifactsForSleep,
    } = await import('../services/session-snapshots');
    const db = drizzle(this.env.DATABASE, { schema });
    const snapshot = await getRestorableSessionSnapshot(db, config.chatSessionId);
    const liveAgentSession = snapshot?.agentSessionId
      ? await db
          .select({ id: schema.agentSessions.id })
          .from(schema.agentSessions)
          .where(
            and(
              eq(schema.agentSessions.id, snapshot.agentSessionId),
              eq(schema.agentSessions.workspaceId, config.workspaceId),
              eq(schema.agentSessions.status, 'running')
            )
          )
          .get()
      : null;
    const snapshotStatus = snapshot?.status ?? null;
    const snapshotDegradation = snapshot?.degradation ?? null;
    if (
      !isSessionSnapshotSleepReleasable(snapshot) ||
      snapshot.status !== 'available' ||
      snapshot.degradation !== 'none' ||
      snapshot.captureGeneration !== null ||
      !snapshot.snapshotGeneration ||
      !liveAgentSession ||
      snapshot.workspaceId !== config.workspaceId ||
      snapshot.nodeId !== config.nodeId ||
      snapshot.runtime !== 'cf-container'
    ) {
      log.warn('vm_agent_container_sleep_preserved_without_snapshot', {
        nodeId: config.nodeId,
        workspaceId: config.workspaceId,
        snapshotStatus,
        snapshotDegradation,
      });
      return 'aborted';
    }
    const snapshotGeneration = snapshot.snapshotGeneration;
    const claimId = crypto.randomUUID();
    // A wake that never committed left these markers; no grant runs, so the row write retires.
    const sleepAlreadyCommitted =
      snapshot.sleepStatus === 'sleeping' && Boolean(snapshot.sleepingAt);
    let pointOfNoReturn = sleepAlreadyCommitted;
    if (!pointOfNoReturn) {
      // Another owner (normally the scheduled VM-neutral sleep transaction) is
      // already preparing/stopping this runtime. It will call sleepForUser()
      // after its own verified commit; do not race or reuse its claim.
      if (snapshot.sleepStatus === 'preparing' || snapshot.sleepStatus === 'stopping')
        return 'retry';
      const claim = await claimSessionSnapshotSleep(db, this.env, {
        chatSessionId: config.chatSessionId,
        claimId,
        force: true,
      });
      if (claim.status !== 'claimed' || claim.phase !== 'preparing') {
        const winner = await getRestorableSessionSnapshot(db, config.chatSessionId);
        return winner?.sleepStatus === 'preparing' || winner?.sleepStatus === 'stopping'
          ? 'retry'
          : 'aborted';
      }
    }
    try {
      if (!pointOfNoReturn) {
        if (!(await verifySessionSnapshotArtifactsForSleep(this.env, snapshot))) {
          throw new Error('Container snapshot artifacts failed durable R2 verification');
        }
        // `aborted` keeps the container awake and open to requests, so the question can arrive.
        const { askInstantAgentBeforeSleep } = await import('../services/session-sleep-question');
        if (await askInstantAgentBeforeSleep(this.env, { claimId, snapshot })) return 'aborted';
        if (
          !(await beginSessionSnapshotStopping(
            db,
            config.chatSessionId,
            claimId,
            snapshotGeneration
          ))
        ) {
          throw new Error('Container sleep claim was cancelled before teardown');
        }
        pointOfNoReturn = true;
      }
      await this.markActiveWorkEnded('container_idle_sleeping');
      const projectDataService = await import('../services/project-data');
      // Each write is idempotent. Once `stopping` is durable, any interruption
      // rolls forward from the scheduled sweeper; the request gate stays closed.
      await projectDataService.sleepSession(this.env, config.projectId, config.chatSessionId);
      await persistRuntimeSleeping(this.env, config, {
        retireCredentials: sleepAlreadyCommitted,
      });
      if (!sleepAlreadyCommitted) {
        if (
          !(await finalizeSessionSnapshotSleeping(
            db,
            this.env,
            config.chatSessionId,
            claimId,
            new Date(),
            { expectedGeneration: snapshotGeneration }
          ))
        ) {
          throw new Error('Container sleep finalization lost its durable claim');
        }
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      let retryRequired = pointOfNoReturn;
      if (pointOfNoReturn) {
        await deferSessionSnapshotStopping(db, this.env, config.chatSessionId, claimId, detail);
      } else {
        await failSessionSnapshotSleepBeforeTeardown(
          db,
          this.env,
          config.chatSessionId,
          claimId,
          detail
        );
        const winner = await getRestorableSessionSnapshot(db, config.chatSessionId);
        retryRequired =
          winner?.sleepStatus === 'preparing' ||
          winner?.sleepStatus === 'stopping' ||
          (winner?.sleepStatus === 'sleeping' && Boolean(winner.sleepingAt));
      }
      log.warn('vm_agent_container_sleep_transaction_deferred', {
        nodeId: config.nodeId,
        workspaceId: config.workspaceId,
        pointOfNoReturn: retryRequired,
        error: detail,
      });
      return retryRequired ? 'retry' : 'aborted';
    }
    log.info('vm_agent_container_runtime_sleeping', {
      nodeId: config.nodeId,
      workspaceId: config.workspaceId,
      message,
    });
    return 'sleeping';
  }

  private async markRuntimeEnded(status: 'stopped' | 'error', message: string): Promise<void> {
    const config = await this.ctx.storage.get<VmAgentContainerLaunchConfig>('launchConfig');
    if (!config) return;
    await persistRuntimeEnded(this.env, config, status, message);
    log.warn('vm_agent_container_runtime_ended', {
      nodeId: config.nodeId,
      workspaceId: config.workspaceId,
      status,
    });
  }
}
