/**
 * Reads of a node's warm state on both sides: the NodeLifecycle DO's stored state and the D1
 * node row. Shared by the warm-node reuse tests.
 */
import { env, runInDurableObject } from 'cloudflare:test';

import type { NodeLifecycleTestDouble } from '../support/expected-error-doubles';

export interface StoredLifecycleState {
  status: 'active' | 'warm' | 'destroying';
  warmSince: number | null;
  claimedByTask: string | null;
}

export function lifecycle(nodeId: string): DurableObjectStub<NodeLifecycleTestDouble> {
  return env.NODE_LIFECYCLE.get(
    env.NODE_LIFECYCLE.idFromName(nodeId)
  ) as DurableObjectStub<NodeLifecycleTestDouble>;
}

export async function lifecycleState(nodeId: string): Promise<StoredLifecycleState | null> {
  return runInDurableObject(
    lifecycle(nodeId),
    async (instance) => (await instance.ctx.storage.get<StoredLifecycleState>('state')) ?? null
  );
}

export async function nodeRow(nodeId: string) {
  return env.DATABASE.prepare('SELECT status, warm_since FROM nodes WHERE id = ?')
    .bind(nodeId)
    .first<{ status: string; warm_since: string | null }>();
}
