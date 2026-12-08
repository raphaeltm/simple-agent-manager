/** D1 fences a create in flight against strict exact-name absence proof. */
import type {
  Provider,
  ProviderRequestContext,
  VMConfig,
  VMInstance,
} from '@simple-agent-manager/providers';
import { and, eq, sql } from 'drizzle-orm';

import * as schema from '../db/schema';
import { log } from '../lib/logger';
import type { NodeDb, NodeRow } from './strict-node-deletion-shared';

export async function createNodeProviderVm(
  db: NodeDb,
  node: NodeRow,
  incarnationId: string,
  provider: Provider,
  config: VMConfig,
  context?: ProviderRequestContext
): Promise<VMInstance> {
  const startedAt = new Date().toISOString();
  const claimed = await db
    .update(schema.nodes)
    .set({
      providerCreateStartedAt: startedAt,
      providerCreateSettledAt: null,
    })
    .where(
      and(
        eq(schema.nodes.id, node.id),
        eq(schema.nodes.userId, node.userId),
        eq(schema.nodes.runtimeIncarnationId, incarnationId),
        sql`${schema.nodes.status} IN ('creating','error')`,
        sql`${schema.nodes.providerInstanceId} IS NULL`,
        sql`(${schema.nodes.providerCreateStartedAt} IS NULL OR ${schema.nodes.providerCreateSettledAt} IS NOT NULL)`
      )
    )
    .run();
  if (claimed.meta.changes !== 1)
    throw new Error('Node create lost its lifecycle or attempt fence');
  try {
    return await (context ? provider.createVM(config, context) : provider.createVM(config));
  } finally {
    // A vanished worker cannot run this: its unsettled marker remains fail-closed. Never let a
    // previous attempt clear a replacement's marker, even if the late HTTP response arrives.
    try {
      await db
        .update(schema.nodes)
        .set({ providerCreateSettledAt: new Date().toISOString() })
        .where(
          and(
            eq(schema.nodes.id, node.id),
            eq(schema.nodes.userId, node.userId),
            eq(schema.nodes.runtimeIncarnationId, incarnationId),
            eq(schema.nodes.providerCreateStartedAt, startedAt)
          )
        )
        .run();
    } catch {
      // Preserve a returned VM identity so provisionNode can publish it. The unsettled marker
      // still forbids absence proof; an observation write must not orphan a successful create.
      log.warn('node_provisioning.create_settlement_unrecorded', { nodeId: node.id });
    }
  }
}
