import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { notifyFailedSweeps } from '../scheduled/failed-sweep-notifications';
import { persistErrorBatchStrict } from '../services/observability-strict';
import { unassignedWorkspaceAbsenceRefusal } from '../services/unassigned-workspace-deletion';
import { cleanupWorkspaceForDeletion } from '../services/workspace-cleanup';
import {
  loadWorkspaceDeletionSnapshot,
  persistDeletionDiagnostic,
  type WorkspaceDeletionIdentity,
} from '../services/workspace-deletion';
import { sameOwnership } from '../services/workspace-deletion-identity';
import {
  DIRECT_PROVISIONING_KEY,
  type DirectProvisioningIntent,
} from './node-lifecycle-provisioning-types';
import {
  WORKSPACE_DELETION_QUARANTINE_MESSAGE,
  workspaceDeletionMaxResidenceMs,
  workspaceDeletionRetryDelayMs,
} from './node-lifecycle-workspace-deletion-support';

export const UNASSIGNED_DELETION_KEY = 'unassigned-deletion:v1';
export interface UnassignedDeletionRequest {
  expected: WorkspaceDeletionIdentity;
  requestedAt: number;
  finalizationStartedAt?: number | null;
  nextAttemptAt: number | null;
  attempts: number;
  claimId: string | null;
  refusal: string;
  quarantinedAt: number | null;
  escalationStatus?: 'pending' | 'delivered' | 'exhausted';
  escalationNextAttemptAt?: number | null;
  escalationAttempts?: number;
}

/** One explicit deletion per workspace-create owner; shares its provisioning mutex and alarm. */
export class NodeLifecycleUnassignedDeletion {
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
    private readonly withLock: <T>(fn: () => Promise<T>) => Promise<T>,
    private readonly recalculateAlarm: () => Promise<void>
  ) {}

  /** Called inside the provisioning mutex. Never infer absence from cancellation or age. */
  async confirm(expected: WorkspaceDeletionIdentity, inFlight: boolean): Promise<boolean> {
    const current = await loadWorkspaceDeletionSnapshot(this.env.DATABASE, expected.workspaceId);
    if (
      current?.status !== 'stopping' ||
      !sameOwnership(current, expected) ||
      expected.nodeId !== null ||
      expected.workspaceGeneration != null
    )
      return false;
    const previous = await this.ctx.storage.get<UnassignedDeletionRequest>(UNASSIGNED_DELETION_KEY);
    if (previous && !sameOwnership(expected, previous.expected)) return false;
    const request: UnassignedDeletionRequest = previous ?? {
      expected,
      requestedAt: Date.now(),
      finalizationStartedAt: null,
      nextAttemptAt: Date.now() + workspaceDeletionRetryDelayMs(this.env, 1),
      attempts: 0,
      claimId: null,
      refusal: 'proof_pending',
      quarantinedAt: null,
    };
    // Persist explicit authority before probing, including when proof/finalization later throws.
    await this.ctx.storage.put(UNASSIGNED_DELETION_KEY, request);
    await this.recalculateAlarm();
    const intent = await this.ctx.storage.get<DirectProvisioningIntent>(DIRECT_PROVISIONING_KEY);
    const refusal = await this.absenceRefusal(expected, intent, inFlight);
    if (!refusal && intent) {
      // Preserve the host-cleanup continuation while the node exists. Only strict proof above
      // permits sealing pending work; start/alarm cannot replay it after an isolate restart.
      if (intent.status === 'pending' || intent.status === 'reporting') {
        await this.ctx.storage.put(DIRECT_PROVISIONING_KEY, {
          ...intent,
          status: 'failed',
          nextAttemptAt: null,
          lastError: 'Explicit deletion sealed after strict host termination',
        });
      }
      request.refusal = 'finalization_pending';
      if (request.finalizationStartedAt == null || request.quarantinedAt !== null) {
        // Positive proof ends the absence episode. Bound finalization separately, so a
        // formerly quarantined request can recover without failed probes renewing either clock.
        request.finalizationStartedAt = Date.now();
        request.quarantinedAt = null;
        request.escalationStatus = undefined;
        request.escalationNextAttemptAt = null;
        request.nextAttemptAt = Date.now() + workspaceDeletionRetryDelayMs(this.env, 1);
      }
    } else request.refusal = refusal ?? 'absence_proof_unconfirmed';
    await this.ctx.storage.put(UNASSIGNED_DELETION_KEY, request);
    await this.recalculateAlarm();
    return refusal === null;
  }

  private async absenceRefusal(
    expected: WorkspaceDeletionIdentity,
    intent: DirectProvisioningIntent | undefined,
    inFlight: boolean
  ): Promise<string | null> {
    if (inFlight) return 'provisioning_in_flight';
    if (!intent) return 'provisioning_intent_missing';
    try {
      return await unassignedWorkspaceAbsenceRefusal(this.env, expected, intent);
    } catch {
      return 'absence_proof_probe_failed';
    }
  }

  /** Cheap local selection only. Network/finalization work runs outside the mutex via waitUntil. */
  async alarm(): Promise<boolean> {
    const request = await this.ctx.storage.get<UnassignedDeletionRequest>(UNASSIGNED_DELETION_KEY);
    if (!request) return false;
    if (request.quarantinedAt !== null) {
      await this.escalationAlarm(request);
      return true;
    }
    if ((request.nextAttemptAt ?? 0) > Date.now()) return true;
    if (
      Date.now() - (request.finalizationStartedAt ?? request.requestedAt) >=
      workspaceDeletionMaxResidenceMs(this.env)
    ) {
      request.quarantinedAt = Date.now();
      request.nextAttemptAt = null;
      request.escalationStatus = 'pending';
      request.escalationNextAttemptAt = Date.now();
      request.escalationAttempts = 0;
      await this.ctx.storage.put(UNASSIGNED_DELETION_KEY, request);
      await this.escalationAlarm(request);
      return true;
    }
    request.attempts++;
    request.claimId = crypto.randomUUID();
    request.nextAttemptAt = Math.min(
      Date.now() + workspaceDeletionRetryDelayMs(this.env, request.attempts),
      (request.finalizationStartedAt ?? request.requestedAt) +
        workspaceDeletionMaxResidenceMs(this.env)
    );
    await this.ctx.storage.put(UNASSIGNED_DELETION_KEY, request);
    this.ctx.waitUntil(this.run(request));
    return true;
  }

  private async run(request: UnassignedDeletionRequest): Promise<void> {
    let finished = false;
    try {
      const current = await loadWorkspaceDeletionSnapshot(
        this.env.DATABASE,
        request.expected.workspaceId
      );
      if (!current || !sameOwnership(current, request.expected)) finished = true;
      else {
        const db = drizzle(this.env.DATABASE, { schema });
        const [workspace] = await db
          .select()
          .from(schema.workspaces)
          .where(eq(schema.workspaces.id, request.expected.workspaceId))
          .limit(1);
        if (
          !workspace ||
          !sameOwnership(
            {
              ...request.expected,
              workspaceId: workspace.id,
              workspaceGeneration: workspace.evictionGeneration,
              nodeId: workspace.nodeId,
              userId: workspace.userId,
              projectId: workspace.projectId,
              chatSessionId: workspace.chatSessionId,
            },
            request.expected
          )
        )
          finished = true;
        else {
          // Reuse explicit snapshot removal and the shared lifecycle finalizer. A persisted
          // deleted/proof row must still finish that finalizer after an earlier failure.
          const outcome = await cleanupWorkspaceForDeletion({
            db,
            env: this.env,
            workspace,
            userId: request.expected.userId,
            mode: 'explicit',
            deleteConfirmedRow: false,
          });
          finished = outcome.status === 'confirmed' || outcome.status === 'superseded';
        }
      }
    } catch (error) {
      log.warn('workspace_deletion.unassigned_retry_failed', {
        workspaceId: request.expected.workspaceId,
        errorType: error instanceof Error ? error.name : 'UnknownError',
      });
    } finally {
      await this.withLock(async () => {
        const current =
          await this.ctx.storage.get<UnassignedDeletionRequest>(UNASSIGNED_DELETION_KEY);
        if (current?.claimId !== request.claimId) return;
        if (finished) await this.ctx.storage.delete(UNASSIGNED_DELETION_KEY);
        else {
          current.claimId = null;
          await this.ctx.storage.put(UNASSIGNED_DELETION_KEY, current);
        }
        await this.recalculateAlarm();
      });
    }
  }

  /** Durable escalation retries never resume teardown and have their own bounded episode. */
  private async escalationAlarm(request: UnassignedDeletionRequest): Promise<void> {
    if (
      request.escalationStatus !== 'pending' ||
      (request.escalationNextAttemptAt ?? 0) > Date.now()
    )
      return;
    if (request.quarantinedAt === null) return;
    const deadline = request.quarantinedAt + workspaceDeletionMaxResidenceMs(this.env);
    if (Date.now() >= deadline) {
      request.escalationStatus = 'exhausted';
      request.escalationNextAttemptAt = null;
      await this.ctx.storage.put(UNASSIGNED_DELETION_KEY, request);
      log.error('workspace_deletion.unassigned_escalation_exhausted', {
        workspaceId: request.expected.workspaceId,
        refusal: request.refusal,
      });
      return;
    }
    request.escalationAttempts = (request.escalationAttempts ?? 0) + 1;
    request.escalationNextAttemptAt = Math.min(
      deadline,
      Date.now() + workspaceDeletionRetryDelayMs(this.env, request.escalationAttempts)
    );
    await this.ctx.storage.put(UNASSIGNED_DELETION_KEY, request);
    await this.recalculateAlarm();
    this.ctx.waitUntil(this.escalate(request));
  }

  private async escalate(request: UnassignedDeletionRequest): Promise<void> {
    const reason = `unassigned_deletion:${request.refusal}`;
    const results = await Promise.allSettled([
      persistDeletionDiagnostic(
        this.env,
        request.expected,
        `Workspace deletion unconfirmed: unassigned retry quarantined (${request.refusal})`
      ),
      // This verified, idempotent admin-log record is the durable escalation receipt.
      // Notification delivery is an additional best-effort channel, never the receipt.
      persistErrorBatchStrict(
        this.env.OBSERVABILITY_DATABASE,
        [
          {
            id: `unassigned-deletion:${request.expected.workspaceId}:${request.quarantinedAt}`,
            timestamp: request.quarantinedAt ?? request.requestedAt,
            source: 'api',
            level: 'error',
            message: WORKSPACE_DELETION_QUARANTINE_MESSAGE,
            context: { reason, attemptCount: request.attempts, operation: 'deletion' },
            workspaceId: request.expected.workspaceId,
            userId: request.expected.userId,
          },
        ],
        this.env
      ),
      notifyFailedSweeps(this.env, ['unassigned-workspace-deletion']),
    ]);
    const failed = results.some((result) => result.status === 'rejected');
    if (failed)
      log.error('workspace_deletion.unassigned_escalation_failed', {
        workspaceId: request.expected.workspaceId,
        reason,
        failedSinks: results.flatMap((result, index) =>
          result.status === 'rejected' ? [index] : []
        ),
      });
    await this.withLock(async () => {
      const current =
        await this.ctx.storage.get<UnassignedDeletionRequest>(UNASSIGNED_DELETION_KEY);
      if (
        current?.quarantinedAt !== request.quarantinedAt ||
        current.escalationAttempts !== request.escalationAttempts ||
        current.quarantinedAt === null
      )
        return;
      if (!failed) {
        current.escalationStatus = 'delivered';
        current.escalationNextAttemptAt = null;
        await this.ctx.storage.put(UNASSIGNED_DELETION_KEY, current);
      }
      await this.recalculateAlarm();
    });
  }
}

/** One alarm owns both records; terminal provisioning must never erase a deletion retry. */
export async function recalculateDirectProvisioningAlarm(
  storage: DurableObjectStorage,
  provisioningFloor = 0
): Promise<void> {
  const intent = await storage.get<DirectProvisioningIntent>(DIRECT_PROVISIONING_KEY);
  const deletion = await storage.get<UnassignedDeletionRequest>(UNASSIGNED_DELETION_KEY);
  const due: number[] = [];
  if (intent && ['pending', 'reporting'].includes(intent.status) && intent.nextAttemptAt !== null)
    due.push(Math.max(intent.nextAttemptAt, provisioningFloor));
  if (deletion?.quarantinedAt === null && deletion.nextAttemptAt !== null)
    due.push(deletion.nextAttemptAt);
  if (
    deletion?.quarantinedAt != null &&
    deletion.escalationStatus === 'pending' &&
    deletion.escalationNextAttemptAt != null
  )
    due.push(deletion.escalationNextAttemptAt);
  if (due.length) await storage.setAlarm(Math.min(...due));
  else await storage.deleteAlarm();
}
