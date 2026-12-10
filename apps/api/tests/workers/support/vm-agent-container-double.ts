/**
 * Test-only Durable Object that stands in for VmAgentContainer under the
 * Miniflare workers pool.
 *
 * WHY A DOUBLE (constructor investigation): the real VmAgentContainer extends
 * `Container` from `@cloudflare/containers`, whose constructor throws when
 * `ctx.container === undefined`:
 *
 *   // @cloudflare/containers dist/lib/container.js (constructor)
 *   if (ctx.container === undefined) {
 *     throw new Error('Containers have not been enabled for this Durable Object
 *     class. Have you correctly setup your Wrangler config? ...');
 *   }
 *
 * Under `@cloudflare/vitest-pool-workers` there is no container service attached
 * to the DO, so `ctx.container` is always `undefined` and constructing the real
 * class throws on instantiation. The Container base additionally creates SQLite
 * schedule tables, schedules alarms, and wires a container monitor — none of
 * which can run in workerd-without-containers. Binding the real class is
 * therefore infeasible.
 *
 * This double mocks ONLY that container shell. It is a plain Durable Object
 * that stores the same `lifecycleStatus` key the real container persists, and
 * its `inspectLifecycle()` RPC calls the REAL shared read helper
 * (`inspectStoredVmAgentContainerLifecycle`) over its own `ctx.storage`. The
 * production heartbeat policy (`shouldDeferRuntimeHeartbeatTimeout`), the RPC
 * shape (`VmAgentContainerLifecycleInspection`), and the terminal classifier
 * (`isVmAgentContainerLifecycleTerminal`) all run on the real code path — only
 * the container runtime itself is replaced.
 */
import { DurableObject } from 'cloudflare:workers';
import { Hono } from 'hono';

import { ACTIVE_WORK_KEY } from '../../../src/durable-objects/vm-agent-container-active-work';
import {
  inspectStoredVmAgentContainerLifecycle,
  type VmAgentContainerLifecycleInspection,
  type VmAgentContainerLifecycleStatus,
} from '../../../src/durable-objects/vm-agent-container-lifecycle';
import {
  persistRuntimeRecovered,
  persistRuntimeRecovering,
} from '../../../src/durable-objects/vm-agent-container-recovery';
import { persistRuntimeSleeping } from '../../../src/durable-objects/vm-agent-container-runtime';
import {
  type StartupSleepStopInput,
  stopContainerForStartupSleep,
} from '../../../src/durable-objects/vm-agent-container-startup-sleep';
import type { Env } from '../../../src/env';
import { handleAppError } from '../../../src/middleware/app-error-handler';
import { sessionSnapshotRoutes } from '../../../src/routes/workspaces/session-snapshots';
import {
  isSessionRecoverySourceTaskGuardValid,
  type SessionRecoverySourceTaskGuard,
} from '../../../src/services/session-recovery-authority';

// These keys MUST match VmAgentContainer's private storage keys so the shared
// read helper observes the same state the production DO would. `lifecycleStatus`
// and RECOVERY_STATE_KEY (`'runtimeRecovery'`) are the container's private
// constants in vm-agent-container.ts; ACTIVE_WORK_KEY is imported from its
// source module to stay drift-safe.
const LIFECYCLE_STATUS_KEY = 'lifecycleStatus';
const RECOVERY_STATE_KEY = 'runtimeRecovery';

export class VmAgentContainerTestDouble extends DurableObject<Env> {
  private releaseSnapshotCompletion?: () => void;
  async __holdSnapshotCompletion(): Promise<void> {
    await this.ctx.storage.put('holdSnapshotCompletion', true);
  }
  async __snapshotCompletionBlocked(): Promise<boolean> {
    return (await this.ctx.storage.get<boolean>('snapshotCompletionBlocked')) ?? false;
  }
  async __releaseSnapshotCompletion(): Promise<void> {
    await this.ctx.storage.delete('holdSnapshotCompletion');
    this.releaseSnapshotCompletion?.();
  }

  async markActiveWorkStarted(): Promise<void> {}
  async markActiveWorkEnded(): Promise<void> {}

  /** HTTP runtime boundary for delivery tests; control-plane scheduling runs unchanged. */
  async proxyHttp(request: Request): Promise<Response> {
    if (new URL(request.url).pathname.endsWith('/hibernate')) return this.captureSnapshot(request);
    if (new URL(request.url).pathname.endsWith('/cancel')) {
      await this.ctx.storage.put(
        'cancelAttempts',
        ((await this.ctx.storage.get<number>('cancelAttempts')) ?? 0) + 1
      );
      return Response.json(
        { error: 'workspace is preserving its final startup checkpoint' },
        { status: 409 }
      );
    }
    // Physical restore is the external runtime boundary; commit its real D1
    // recovery writers before returning the restored runtime's capabilities.
    if ((await this.ctx.storage.get<boolean>('simulatedContainerRunning')) === false) {
      const identity = await this.ctx.storage.get<{ workspaceId: string; nodeId: string }>(
        'snapshotRuntimeIdentity'
      );
      if (identity) {
        const row = await this.env.DATABASE.prepare(
          `SELECT w.user_id,w.project_id,w.chat_session_id,
          s.agent_session_id,n.runtime_incarnation_id FROM workspaces w JOIN nodes n ON n.id=w.node_id
          JOIN session_snapshots s ON s.workspace_id=w.id WHERE w.id=?`
        )
          .bind(identity.workspaceId)
          .first<{
            user_id: string;
            project_id: string;
            chat_session_id: string;
            agent_session_id: string;
            runtime_incarnation_id: string;
          }>();
        if (!row) throw new Error('Cold wake identity missing');
        const target = await persistRuntimeRecovering(this.env, {
          ...identity,
          userId: row.user_id,
          projectId: row.project_id,
          chatSessionId: row.chat_session_id,
          agentSessionId: row.agent_session_id,
          runtimeIncarnationId: row.runtime_incarnation_id,
        });
        if (!target || !(await persistRuntimeRecovered(this.env, target, 'none')))
          throw new Error('Cold wake refused');
        await this.ctx.storage.put('simulatedContainerRunning', true);
        await this.ctx.storage.delete('heldWorkspaceMutationFence');
        await this.ctx.storage.put('lifecycleStatus', 'running');
      }
    }
    const { versionedPromptCapabilities, acceptedPromptResponse } =
      await import('../../helpers/vm-prompt-delivery-fixtures');
    if (request.method === 'GET') return Response.json(versionedPromptCapabilities('test-runtime'));
    const body = (await request.json()) as { deliveryId: string; prompt: string };
    const submissions = (await this.ctx.storage.get<string[]>('promptSubmissions')) ?? [];
    submissions.push(body.deliveryId);
    await this.ctx.storage.put('promptSubmissions', submissions);
    const sessionId = new URL(request.url).pathname.split('/')[4]!;
    return Response.json(
      acceptedPromptResponse(sessionId, body.deliveryId, 'test-runtime', Date.now())
    );
  }

  async captureSnapshot(request: Request): Promise<Response> {
    const body = (await request.json()) as {
      chatSessionId: string;
      workspaceCallbackToken: string;
      runtime: string;
      agentType: string;
      freshHarnessExpected?: boolean;
    };
    await this.ctx.storage.put('snapshotRequest', body);
    body.workspaceCallbackToken ||=
      (await this.ctx.storage.get<string>('snapshotCallbackToken')) ?? '';
    const parts = new URL(request.url).pathname.split('/');
    const workspaceId = parts[2]!;
    const agentSessionId = parts[4]!;
    const nodeId = await this.env.DATABASE.prepare('SELECT node_id FROM workspaces WHERE id=?')
      .bind(workspaceId)
      .first<string>('node_id');
    await this.ctx.storage.put('snapshotRuntimeIdentity', { workspaceId, nodeId });
    const app = new Hono<{ Bindings: Env }>();
    app.onError(handleAppError);
    app.route('/api/workspaces', sessionSnapshotRoutes);
    const call = async (path: string, method: string, payload: unknown) => {
      const response = await app.request(
        `/api/workspaces/${workspaceId}/session-snapshot/${path}`,
        {
          method,
          headers: {
            Authorization: `Bearer ${body.workspaceCallbackToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        },
        this.env
      );
      if (!response.ok)
        throw new Error(`Snapshot ${path}: ${response.status} ${await response.text()}`);
      return response;
    };
    const prepared = (await (
      await call('prepare', 'POST', {
        chatSessionId: body.chatSessionId,
        agentSessionId,
        runtime: body.runtime,
      })
    ).json()) as { generation: string };
    const fenceFault = await this.ctx.storage.get<string>('snapshotFenceFault');
    if (body.freshHarnessExpected && fenceFault !== 'omit')
      await this.ctx.storage.put('heldWorkspaceMutationFence', {
        mutationFenceId: `fence-${prepared.generation}`,
        snapshotGeneration: prepared.generation,
        agentSessionId,
        workspaceId,
      });
    const artifacts: Record<string, { sizeBytes: number; sha256: string }> = {};
    for (const artifact of ['home', 'wip']) {
      const bytes = new TextEncoder().encode(
        `saved ${artifact}: PTY edits before ACP auth failure`
      );
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      const sha256 = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
      const response = await app.request(
        `/api/workspaces/${workspaceId}/session-snapshot/artifacts/${artifact}?chatSessionId=${body.chatSessionId}&generation=${prepared.generation}`,
        {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${body.workspaceCallbackToken}`,
            'Content-Length': String(bytes.length),
            'x-sam-content-sha256': sha256,
          },
          body: bytes,
        },
        this.env
      );
      if (!response.ok)
        throw new Error(`Snapshot artifact: ${response.status} ${await response.text()}`);
      artifacts[artifact] = { sizeBytes: bytes.length, sha256 };
    }
    if (await this.ctx.storage.get('holdSnapshotCompletion')) {
      await this.ctx.storage.put('snapshotCompletionBlocked', true);
      await new Promise<void>((resolve) => {
        this.releaseSnapshotCompletion = resolve;
      });
    }
    await call('complete', 'POST', {
      chatSessionId: body.chatSessionId,
      agentSessionId,
      generation: prepared.generation,
      status: 'available',
      degradation: 'none',
      runtime: body.runtime,
      baseCommit: 'a'.repeat(40),
      manifest: {
        version: 1,
        chatSessionId: body.chatSessionId,
        workspaceId,
        agentSessionId,
        agentType: body.agentType,
        ...(body.freshHarnessExpected
          ? {
              harnessResumeMode: 'fresh',
              ...(fenceFault === 'omit'
                ? {}
                : { workspaceMutationFenceId: `fence-${prepared.generation}` }),
            }
          : { acpSessionId: `recovered-${agentSessionId}` }),
        baseCommit: 'a'.repeat(40),
        git: { branch: 'main', detached: false },
        status: 'available',
        degradation: 'none',
        skipped: [],
        artifacts,
        createdAt: new Date().toISOString(),
      },
    });
    if (fenceFault === 'drop') await this.ctx.storage.delete('heldWorkspaceMutationFence');
    return Response.json({ status: 'pending', accepted: true });
  }

  async __seedSnapshotCallbackToken(token: string): Promise<void> {
    await this.ctx.storage.put('snapshotCallbackToken', token);
  }

  async __snapshotRequest(): Promise<unknown> {
    return this.ctx.storage.get('snapshotRequest');
  }

  async sleepForUser(expected?: StartupSleepStopInput): Promise<void> {
    const remaining = (await this.ctx.storage.get<number>('sleepFailuresRemaining')) ?? 0;
    await this.ctx.storage.put(
      'sleepAttempts',
      ((await this.ctx.storage.get<number>('sleepAttempts')) ?? 0) + 1
    );
    if (expected) {
      const identity = await this.ctx.storage.get<{ nodeId: string; workspaceId: string }>(
        'snapshotRuntimeIdentity'
      );
      if (!identity) throw new Error('Snapshot runtime identity missing');
      let running = (await this.ctx.storage.get<boolean>('simulatedContainerRunning')) ?? true;
      await stopContainerForStartupSleep({
        env: this.env,
        storage: this.ctx.storage,
        expected,
        ...identity,
        isRunning: () => running,
        verifyMutationFence: async (scope) => {
          const held = await this.ctx.storage.get<{
            mutationFenceId: string;
            snapshotGeneration: string;
            workspaceId: string;
          }>('heldWorkspaceMutationFence');
          if (
            !held ||
            held.mutationFenceId !== scope.workspaceMutationFenceId ||
            held.snapshotGeneration !== scope.snapshotGeneration ||
            held.workspaceId !== scope.workspaceId
          )
            throw new Error('Runtime mutation fence proof changed');
        },
        clearRecovery: async () => {
          await this.ctx.storage.delete('runtimeRecovery');
          await this.ctx.storage.delete('sourceTaskWakeGuard');
        },
        endActiveWork: async () => {
          await this.ctx.storage.delete(ACTIVE_WORK_KEY);
        },
        stop: async () => {
          await this.ctx.storage.put(
            'containerStopSignals',
            ((await this.ctx.storage.get<number>('containerStopSignals')) ?? 0) + 1
          );
          if (remaining > 0 && !(await this.ctx.storage.get('sleepFailureAfterPersist'))) {
            await this.ctx.storage.put('sleepFailuresRemaining', remaining - 1);
            throw new Error('Test runtime temporarily refused container sleep');
          }
          running = false;
          await this.ctx.storage.put('simulatedContainerRunning', false);
        },
      });
      if (remaining > 0) {
        await persistRuntimeSleeping(this.env, identity);
        await this.ctx.storage.put('sleepFailuresRemaining', remaining - 1);
        throw new Error('Test lost successful sleep response');
      }
      return;
    }
    if (remaining > 0) {
      if (await this.ctx.storage.get('sleepFailureAfterPersist')) {
        const identity = await this.ctx.storage.get<{ nodeId: string; workspaceId: string }>(
          'snapshotRuntimeIdentity'
        );
        if (!identity) throw new Error('Snapshot runtime identity missing');
        await persistRuntimeSleeping(this.env, identity);
        await this.ctx.storage.put(LIFECYCLE_STATUS_KEY, 'sleeping');
      }
      await this.ctx.storage.put('sleepFailuresRemaining', remaining - 1);
      throw new Error('Test runtime temporarily refused container sleep');
    }
    await this.ctx.storage.put(LIFECYCLE_STATUS_KEY, 'sleeping');
  }

  async __snapshotFenceFault(mode: 'omit' | 'drop' | 'none'): Promise<void> {
    await this.ctx.storage.put('snapshotFenceFault', mode);
  }

  async __cancelAttempts(): Promise<number> {
    return (await this.ctx.storage.get<number>('cancelAttempts')) ?? 0;
  }

  async __containerStopSignals(): Promise<number> {
    return (await this.ctx.storage.get<number>('containerStopSignals')) ?? 0;
  }

  async __sleepAttempts(): Promise<number> {
    return (await this.ctx.storage.get<number>('sleepAttempts')) ?? 0;
  }

  async __failSleepAttempts(attempts: number, afterPersist = false): Promise<void> {
    await this.ctx.storage.put('sleepFailureAfterPersist', afterPersist);
    await this.ctx.storage.put('sleepFailuresRemaining', attempts);
  }

  async __promptSubmissions(): Promise<string[]> {
    return (await this.ctx.storage.get<string[]>('promptSubmissions')) ?? [];
  }

  /**
   * Container-less vertical slice for the production guard's D1 check and DO
   * preparation boundary. The real Container base cannot run in Miniflare,
   * but this method deliberately uses the production SQL helper before
   * recording that request preparation was reached.
   */
  async __guardedPrepare(sourceTaskGuard: SessionRecoverySourceTaskGuard): Promise<{
    authorized: boolean;
    prepared: boolean;
  }> {
    const authorized = await isSessionRecoverySourceTaskGuardValid(
      this.env.DATABASE,
      sourceTaskGuard
    );
    if (!authorized) return { authorized: false, prepared: false };
    await this.ctx.storage.put('guardedPrepareReached', true);
    return { authorized: true, prepared: true };
  }

  /**
   * Mirrors VmAgentContainer.inspectLifecycle() exactly: same shared read
   * helper, same storage keys. Keeps the real RPC contract on the code path.
   */
  async inspectLifecycle(): Promise<VmAgentContainerLifecycleInspection> {
    return inspectStoredVmAgentContainerLifecycle(
      this.ctx.storage,
      RECOVERY_STATE_KEY,
      ACTIVE_WORK_KEY
    );
  }

  /**
   * Test-only seeding RPC: writes the lifecycle status the real container would
   * have persisted (e.g. 'sleeping' after idle handback, 'stopped'/'error' after
   * termination) so the real classifier decides the outcome.
   */
  async __seedLifecycle(status: VmAgentContainerLifecycleStatus): Promise<void> {
    await this.ctx.storage.put(LIFECYCLE_STATUS_KEY, status);
    await this.ctx.storage.put('simulatedContainerRunning', status === 'running');
  }

  /**
   * Production cleanup calls VmAgentContainer.destroyForUser() after a stuck
   * cf-container task is failed. The workers tests only need the RPC contract
   * and persisted terminal lifecycle; no real container runtime exists here.
   */
  async __failDestroyAttempts(attempts: number): Promise<void> {
    await this.ctx.storage.put('destroyFailuresRemaining', attempts);
  }

  async __destroyAttempts(): Promise<number> {
    return (await this.ctx.storage.get<number>('destroyAttempts')) ?? 0;
  }

  async destroyForUser(_userId: string): Promise<void> {
    const attempts = (await this.ctx.storage.get<number>('destroyAttempts')) ?? 0;
    await this.ctx.storage.put('destroyAttempts', attempts + 1);
    const remaining = (await this.ctx.storage.get<number>('destroyFailuresRemaining')) ?? 0;
    if (remaining > 0) {
      await this.ctx.storage.put('destroyFailuresRemaining', remaining - 1);
      throw new Error('Test runtime temporarily refused container destruction');
    }
    await this.ctx.storage.put(LIFECYCLE_STATUS_KEY, 'stopped');
  }
}
