import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import type { DirectProvisioningInput } from '../services/direct-provisioning';
import {
  assertDirectCreationAuthority,
  continueDirectWorkspaceCreation,
} from '../services/direct-workspace-creation';
import { NodeAllocationUncertainError } from '../services/node-allocation-recovery';
import { provisionNode } from '../services/node-provisioning';
import { releaseDurableTunnelBeforeVm } from '../services/node-provisioning-predicates';
import { NodeTunnelSetupRetryableError } from '../services/node-tunnel-provisioning-failure';
import { unassignedDeletionDiagnostic } from '../services/unassigned-workspace-deletion';
import type { WorkspaceDeletionIdentity } from '../services/workspace-deletion';
import { attemptDeadlineMs, logAttemptFailure } from './node-lifecycle-provisioning-attempt';
import { reportProvisioningExhausted } from './node-lifecycle-provisioning-exhaustion';
import {
  DEFAULT_NODE_PROVISIONING_MAX_AGE_MS,
  DEFAULT_NODE_PROVISIONING_MAX_ATTEMPTS,
  DEFAULT_NODE_PROVISIONING_REQUEST_TIMEOUT_MS,
  DEFAULT_NODE_PROVISIONING_RETRY_INTERVAL_MS,
  DIRECT_PROVISIONING_KEY,
  type DirectProvisioningIntent,
} from './node-lifecycle-provisioning-types';
import { cleanupExhaustedTunnelSetup } from './node-lifecycle-tunnel-failure';
import {
  NodeLifecycleUnassignedDeletion,
  recalculateDirectProvisioningAlarm,
  UNASSIGNED_DELETION_KEY,
  type UnassignedDeletionRequest,
} from './node-lifecycle-unassigned-deletion';
export {
  DEFAULT_NODE_PROVISIONING_MAX_AGE_MS,
  DEFAULT_NODE_PROVISIONING_MAX_ATTEMPTS,
  DEFAULT_NODE_PROVISIONING_REQUEST_TIMEOUT_MS,
  DEFAULT_NODE_PROVISIONING_RETRY_INTERVAL_MS,
  DIRECT_PROVISIONING_KEY,
  type DirectProvisioningIntent,
} from './node-lifecycle-provisioning-types';

function positive(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** Separate prefixed instances isolate each workspace from the node's warm/deletion alarm. */
export class NodeLifecycleProvisioning {
  private lock: Promise<unknown> = Promise.resolve();
  private inFlight = false;
  async unassignedDeletionDiagnostic(): Promise<string> {
    const refusal = await this.ctx.storage.get<UnassignedDeletionRequest>(UNASSIGNED_DELETION_KEY);
    return (
      `${refusal?.refusal ?? 'proof_unchecked'}; ` +
      unassignedDeletionDiagnostic(
        await this.ctx.storage.get<DirectProvisioningIntent>(DIRECT_PROVISIONING_KEY),
        this.inFlight
      )
    );
  }
  private deletionController?: NodeLifecycleUnassignedDeletion;
  private deletion(): NodeLifecycleUnassignedDeletion {
    this.deletionController ??= new NodeLifecycleUnassignedDeletion(
      this.ctx,
      this.env,
      (fn) => this.withLock(fn),
      () => this.recalculateAlarm()
    );
    return this.deletionController;
  }
  private async recalculateAlarm(floor = 0): Promise<void> {
    await recalculateDirectProvisioningAlarm(this.ctx.storage, floor);
  }
  async confirmUnassignedDeletion(expected: WorkspaceDeletionIdentity): Promise<boolean> {
    return this.withLock(() => this.deletion().confirm(expected, this.inFlight));
  }

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env
  ) {}

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.lock.then(fn);
    this.lock = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }
  async start(input: DirectProvisioningInput): Promise<void> {
    await this.withLock(async () => {
      const previous =
        await this.ctx.storage.get<DirectProvisioningIntent>(DIRECT_PROVISIONING_KEY);
      if (previous) {
        if (JSON.stringify(previous.input) !== JSON.stringify(input))
          throw new Error('Provisioning intent identity changed');
        if (previous.nextAttemptAt !== null) await this.recalculateAlarm();
        return;
      }
      const node = await this.env.DATABASE.prepare(
        'SELECT user_id,runtime_incarnation_id FROM nodes WHERE id=?'
      )
        .bind(input.nodeId)
        .first<{ user_id: string; runtime_incarnation_id: string | null }>();
      if (!node || node.user_id !== input.userId || !node.runtime_incarnation_id)
        throw new Error('Provisioning node identity is unavailable');
      const intent: DirectProvisioningIntent = {
        input,
        initialIncarnationId: node.runtime_incarnation_id,
        incarnationId: crypto.randomUUID(),
        createdAt: Date.now(),
        providerCreateRequested: false,
        nextAttemptAt: Date.now(),
        attempts: 0,
        status: 'pending',
        lastError: null,
      };
      await this.ctx.storage.put(DIRECT_PROVISIONING_KEY, intent);
      await this.recalculateAlarm();
    });
  }

  /** Cheap alarm critical path: persist next eligibility before launching bounded network work. */
  async alarm(): Promise<boolean> {
    return this.withLock(async () => {
      const deletionPresent = await this.deletion().alarm();
      const intent = await this.ctx.storage.get<DirectProvisioningIntent>(DIRECT_PROVISIONING_KEY);
      if (!intent) {
        await this.recalculateAlarm();
        return deletionPresent;
      }
      if (intent.status !== 'pending' && intent.status !== 'reporting') {
        await this.recalculateAlarm();
        return true;
      }
      if (this.inFlight || (intent.nextAttemptAt !== null && intent.nextAttemptAt > Date.now())) {
        await this.recalculateAlarm(Date.now() + this.retryMs());
        return true;
      }
      if (
        intent.status === 'reporting' ||
        intent.attempts >=
          positive(
            this.env.NODE_PROVISIONING_MAX_ATTEMPTS,
            DEFAULT_NODE_PROVISIONING_MAX_ATTEMPTS
          ) ||
        Date.now() - intent.createdAt >=
          positive(this.env.NODE_PROVISIONING_MAX_AGE_MS, DEFAULT_NODE_PROVISIONING_MAX_AGE_MS)
      ) {
        intent.status = 'reporting';
        intent.lastError ??=
          'Durable provisioning did not converge before its bounded recovery deadline';
        if (
          (intent.reportAttempts ?? 0) >=
          positive(this.env.NODE_PROVISIONING_MAX_ATTEMPTS, DEFAULT_NODE_PROVISIONING_MAX_ATTEMPTS)
        ) {
          intent.status = 'unresolved';
          intent.nextAttemptAt = null;
          await this.ctx.storage.put(DIRECT_PROVISIONING_KEY, intent);
          await this.recalculateAlarm();
          return true;
        }
        intent.reportAttempts = (intent.reportAttempts ?? 0) + 1;
        intent.nextAttemptAt = Date.now() + this.retryMs();
        await this.ctx.storage.put(DIRECT_PROVISIONING_KEY, intent);
        await this.recalculateAlarm();
        this.inFlight = true;
        this.ctx.waitUntil(
          this.publishExhaustion(intent).finally(() => {
            this.inFlight = false;
          })
        );
        return true;
      }
      intent.attempts++;
      intent.nextAttemptAt = Date.now() + this.retryMs();
      await this.ctx.storage.put(DIRECT_PROVISIONING_KEY, intent);
      await this.recalculateAlarm();
      this.inFlight = true;
      this.ctx.waitUntil(
        this.run(intent).finally(() => {
          this.inFlight = false;
        })
      );
      return true;
    });
  }

  private retryMs(): number {
    return positive(
      this.env.NODE_PROVISIONING_RETRY_INTERVAL_MS,
      DEFAULT_NODE_PROVISIONING_RETRY_INTERVAL_MS
    );
  }

  private async run(intent: DirectProvisioningIntent): Promise<void> {
    const timeout = positive(
      this.env.NODE_PROVISIONING_REQUEST_TIMEOUT_MS,
      DEFAULT_NODE_PROVISIONING_REQUEST_TIMEOUT_MS
    );
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const { input } = intent;
      const workspaceInput = input.workspace;
      const db = drizzle(this.env.DATABASE, { schema });
      const node = (
        await db.select().from(schema.nodes).where(eq(schema.nodes.id, input.nodeId)).limit(1)
      )[0];
      if (!node || node.userId !== input.userId) {
        await this.finish(intent, 'failed', 'Node no longer exists or belongs to this intent');
        return;
      }
      // Each Cloudflare request keeps `timeout` (CF_API_TIMEOUT_MS below); the attempt has its own
      // admin-set budget. What it does and does not cut: node-lifecycle-provisioning-attempt.ts.
      const deadlineMs = await attemptDeadlineMs(this.env, node, intent, timeout);
      timer = setTimeout(
        () =>
          controller.abort(
            new NodeAllocationUncertainError('Provisioning request deadline elapsed')
          ),
        deadlineMs
      );
      const mustAllocate = !input.workspace || input.workspace.mustProvisionNode;
      if (
        mustAllocate &&
        node.runtimeIncarnationId !== intent.initialIncarnationId &&
        node.runtimeIncarnationId !== intent.incarnationId
      ) {
        throw new NodeAllocationUncertainError(
          'Node incarnation changed; operator recovery is required'
        );
      }
      if (mustAllocate && !intent.allocationComplete) {
        const result = await provisionNode(
          input.nodeId,
          { ...this.env, CF_API_TIMEOUT_MS: String(timeout) },
          input.workspace
            ? {
                projectId: input.workspace.placement.projectId,
                chatSessionId: input.workspace.chatSessionId ?? '',
                taskId: input.workspace.taskId,
                taskMode: 'conversation',
              }
            : undefined,
          {
            signal: controller.signal,
            durableAllocation: {
              createdAt: intent.createdAt,
              initialIncarnationId: intent.initialIncarnationId,
              incarnationId: intent.incarnationId,
              providerCreateRequested: intent.providerCreateRequested,
              markProviderCreateRequested: () => this.recordCreateRequested(intent, true),
              clearProviderCreateRequested: () => this.recordCreateRequested(intent, false),
            },
            authorityProjectId: input.workspace?.placement.projectId,
            assertExternalMutationAuthority: workspaceInput
              ? () => assertDirectCreationAuthority(this.env, workspaceInput, false)
              : undefined,
          }
        );
        const provisioned = await this.env.DATABASE.prepare(
          "SELECT id FROM nodes WHERE id=? AND user_id=? AND runtime_incarnation_id=? AND provider_instance_id IS NOT NULL AND status IN ('creating','running','error') AND runtime_termination_confirmed_at IS NULL"
        )
          .bind(input.nodeId, input.userId, intent.incarnationId)
          .first();
        if (result?.allocationConfirmed && provisioned) {
          // A heartbeat is not allocation completion. Persist only after provisionNode's
          // provider publication and current-authority checks returned positively.
          // A successful asynchronous-IP allocation proceeds through normal heartbeat/DNS backfill.
          await this.withLock(async () => {
            const current =
              await this.ctx.storage.get<DirectProvisioningIntent>(DIRECT_PROVISIONING_KEY);
            if (current?.attempts === intent.attempts && current.status === 'pending') {
              current.allocationComplete = true;
              await this.ctx.storage.put(DIRECT_PROVISIONING_KEY, current);
            }
          });
        }
      }
      if (!input.workspace) {
        const currentNode = await this.env.DATABASE.prepare(
          'SELECT status,error_message FROM nodes WHERE id=? AND user_id=? AND runtime_incarnation_id IN (?,?)'
        )
          .bind(input.nodeId, input.userId, intent.incarnationId, intent.initialIncarnationId)
          .first<{ status: string; error_message: string | null }>();
        if (currentNode?.status === 'creating') return;
        if (currentNode?.status !== 'running') {
          await this.finish(
            intent,
            'failed',
            currentNode?.error_message || 'Node provisioning did not complete'
          );
          return;
        }
      }
      // Provider work has its own deadline. Readiness/dispatch each use the shorter background tier.
      if (timer) clearTimeout(timer);
      const continuationEnv = {
        ...this.env,
        CF_API_TIMEOUT_MS: String(timeout),
        NODE_AGENT_READY_TIMEOUT_MS: String(timeout),
        NODE_AGENT_READY_POLL_INTERVAL_MS: String(timeout),
        NODE_AGENT_REQUEST_TIMEOUT_MS: String(timeout),
      };
      const completed =
        !input.workspace ||
        (await continueDirectWorkspaceCreation(
          continuationEnv,
          input.workspace,
          mustAllocate ? intent.incarnationId : undefined
        ));
      if (completed) await this.finish(intent, 'complete', null);
    } catch (error) {
      logAttemptFailure(intent, error);
      await this.withLock(async () => {
        const current =
          await this.ctx.storage.get<DirectProvisioningIntent>(DIRECT_PROVISIONING_KEY);
        if (!current || current.attempts !== intent.attempts || current.status !== 'pending')
          return;
        current.lastError = error instanceof Error ? error.message : String(error);
        current.tunnelFailureBeforeVm = error instanceof NodeTunnelSetupRetryableError;
        await this.ctx.storage.put(DIRECT_PROVISIONING_KEY, current);
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Record, before the create POST, that a VM may exist (`true`); withdraw it once the provider
   * proved the request was never sent (`false`). Fenced on the attempt; throws when superseded.
   */
  private async recordCreateRequested(intent: DirectProvisioningIntent, requested: boolean) {
    await this.withLock(async () => {
      const current = await this.ctx.storage.get<DirectProvisioningIntent>(DIRECT_PROVISIONING_KEY);
      if (!current || current.attempts !== intent.attempts || current.status !== 'pending') {
        throw new NodeAllocationUncertainError(
          'Provisioning attempt was superseded before its provider create record changed'
        );
      }
      if (current.providerCreateRequested !== requested) {
        current.providerCreateRequested = requested;
        await this.ctx.storage.put(DIRECT_PROVISIONING_KEY, current);
      }
    });
  }

  private async finish(
    intent: DirectProvisioningIntent,
    status: 'complete' | 'failed',
    message: string | null
  ): Promise<void> {
    const ended = await this.withLock(async () => {
      const current = await this.ctx.storage.get<DirectProvisioningIntent>(DIRECT_PROVISIONING_KEY);
      if (!current || current.attempts !== intent.attempts || current.status !== 'pending')
        return null;
      await this.ctx.storage.put(DIRECT_PROVISIONING_KEY, {
        ...current,
        status,
        nextAttemptAt: null,
        lastError: message,
      });
      await this.recalculateAlarm();
      return current;
    });
    if (ended && status === 'failed') await releaseDurableTunnelBeforeVm(this.env, ended);
  }

  private async publishExhaustion(intent: DirectProvisioningIntent): Promise<void> {
    try {
      await reportProvisioningExhausted(this.env, intent);
      await cleanupExhaustedTunnelSetup(this.env, intent);
      await this.withLock(async () => {
        const current =
          await this.ctx.storage.get<DirectProvisioningIntent>(DIRECT_PROVISIONING_KEY);
        if (current?.status !== 'reporting' || current.reportAttempts !== intent.reportAttempts)
          return;
        current.status = 'unresolved';
        current.nextAttemptAt = null;
        delete current.reportError;
        await this.ctx.storage.put(DIRECT_PROVISIONING_KEY, current);
        await this.recalculateAlarm();
      });
    } catch (error) {
      log.error('node_provisioning.recovery_report_failed', { error: String(error) });
      await this.withLock(async () => {
        const current =
          await this.ctx.storage.get<DirectProvisioningIntent>(DIRECT_PROVISIONING_KEY);
        if (current?.status !== 'reporting' || current.reportAttempts !== intent.reportAttempts)
          return;
        current.reportError = String(error);
        await this.ctx.storage.put(DIRECT_PROVISIONING_KEY, current);
      });
    }
  }
}
